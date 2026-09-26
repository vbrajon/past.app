import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { drive } from "../drive.js"

// The CLI against a real authorizer (fs store), one process per command like a user's shell: `sync` mirrors by object
// id (same size, other bytes: fetched again), renames on a remote mv, removes only what it wrote; `backup` pushes new
// and changed files and deletes nothing.
const ROOT = join(import.meta.dir, "..")
// The CLI as Bun runs the source, or — RUNTIME=node, after `bun run prepack` — as Node runs the built bin users get.
const PAST = process.env.RUNTIME === "node" ? ["node", join(ROOT, "cli/past.js")] : [process.execPath, join(ROOT, "cli/past.ts")]
const CHROME = process.env.CHROME || ["Brave Browser", "Google Chrome", "Chromium", "Microsoft Edge"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`).find((p) => existsSync(p))
const root = mkdtempSync(join(tmpdir(), "past-cli-"))
const cfg = mkdtempSync(join(tmpdir(), "past-cfg-"))
const work = mkdtempSync(join(tmpdir(), "past-work-"))
const cache = mkdtempSync(join(tmpdir(), "past-cache-"))
// A port the OS hands out, not a guess in a range: a stale server from a killed run used to answer /health here and
// the suite would then talk to another drive's state, failing in ways that look like the code changed.
const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
const port = probe.port
probe.stop(true)
const origin = `http://127.0.0.1:${port}`
const code = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")
const material = new TextEncoder().encode(code)
const hk = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveBits"])
const proof = Buffer.from(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("drive-recovery-proof") }, hk, 256)).toString("base64url")
drive.mk = crypto.getRandomValues(new Uint8Array(32))
const envelope = await drive.sealMK(material)
mkdirSync(join(root, ".auth"), { recursive: true })
writeFileSync(join(root, ".auth", "state.json"), JSON.stringify({ recovery: { pub: "", envelope, proof, label: "recovery", counter: 0, at: 0 } }))
const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
// Bounded: an unbounded wait on /health turns a server that never came up into a suite that hangs, and a foreign
// server on the port into a suite that passes against someone else's drive. Ten seconds, then say so.
for (let i = 0; ; i++) {
  if (i > 100) throw new Error(`nothing healthy on ${origin} after 10 s (its own server exited ${server.exitCode})`)
  try { if ((await fetch(`${origin}/health`)).ok) break } catch {}
  await Bun.sleep(100)
}
afterAll(() => { server.kill(); for (const d of [root, cfg, cache, work]) rmSync(d, { recursive: true, force: true }) })

async function past(...args: string[]) {
  const p = Bun.spawn([...PAST, ...args], { cwd: work, env: { ...process.env, XDG_CONFIG_HOME: cfg, XDG_CACHE_HOME: cache }, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { out: out.trim(), err: err.trim(), exit: await p.exited }
}
const tree = (dir: string) => readdirSync(dir, { recursive: true }).filter((p) => !String(p).startsWith(".past")).sort()

test("sync mirrors by object id, renames on mv, removes only its own files; backup pushes new and changed", async () => {
  expect((await past("login", origin, code)).exit).toBe(0)
  writeFileSync(join(work, "hello.txt"), "hello world")
  utimesSync(join(work, "hello.txt"), new Date(), new Date(1_700_000_000_000))
  expect((await past("put", "hello.txt", "trip/hello.txt")).exit).toBe(0)
  expect((await past("put", "hello.txt", "/trip/sub/same.txt")).exit).toBe(0)
  expect((await past("mv", "trip/sub", "moved")).out).toBe("/trip/sub → /moved")
  expect((await past("mv", "trip/hello.txt", "moved")).out).toBe("/trip/hello.txt → /moved/hello.txt")
  expect((await past("mv", "moved/hello.txt", "moved/same.txt")).err).toBe("already there: /moved/same.txt")
  expect((await past("ls", "moved")).out.split("\n").map((l) => l.trim())).toEqual(["11 B  hello.txt", "11 B  same.txt"])

  const mirror = join(work, "mirror")
  expect((await past("sync", mirror)).err).toEndWith(`2 fetched, 0 moved, 0 removed, 0 unchanged: ${mirror}`)
  expect(tree(mirror)).toEqual(["moved", "moved/hello.txt", "moved/same.txt"])
  expect(statSync(join(mirror, "moved/hello.txt")).mtimeMs).toBe(1_700_000_000_000)
  expect((await past("sync", mirror)).err).toEndWith("0 fetched, 0 moved, 0 removed, 2 unchanged: " + mirror)

  // Same size, other bytes: a new object, fetched. A remote rm: the local copy goes, the stranger beside it stays.
  writeFileSync(join(work, "hello.txt"), "HELLO WORLD")
  expect((await past("put", "hello.txt", "moved/same.txt")).out).toContain("(replaced; the old one is in the trash)")
  expect((await past("rm", "moved/hello.txt")).out).toBe("1 file moved to the trash (restorable for 30 days)")
  writeFileSync(join(mirror, "moved/local.txt"), "mine")
  expect((await past("sync", mirror)).err).toEndWith("1 fetched, 0 moved, 1 removed, 0 unchanged: " + mirror)
  expect(readFileSync(join(mirror, "moved/same.txt"), "utf8")).toBe("HELLO WORLD")
  expect(tree(mirror)).toEqual(["moved", "moved/local.txt", "moved/same.txt"])

  // A remote mv is a local rename: nothing fetched.
  expect((await past("mv", "moved/same.txt", "renamed/same.txt")).exit).toBe(0)
  expect((await past("sync", mirror)).err).toEndWith("0 fetched, 1 moved, 0 removed, 0 unchanged: " + mirror)
  expect(tree(mirror)).toEqual(["moved", "moved/local.txt", "renamed", "renamed/same.txt"])
  expect(JSON.parse(readFileSync(join(mirror, ".past/sync.json"), "utf8"))).toEqual({ origin, files: { "/renamed/same.txt": expect.stringMatching(/^[0-9a-f]{32}$/) } })

  const src = join(work, "src")
  mkdirSync(join(src, "deep"), { recursive: true })
  writeFileSync(join(src, "a.txt"), "aaa")
  writeFileSync(join(src, "deep/b.txt"), "bbbb")
  expect((await past("backup", src, "laptop")).err).toEndWith("2 backed up to /laptop, 0 already there")
  expect((await past("backup", src, "laptop")).err).toEndWith("0 backed up to /laptop, 2 already there")
  writeFileSync(join(src, "a.txt"), "aaaa!")
  expect((await past("backup", src, "laptop")).err).toEndWith("1 backed up to /laptop, 1 already there")
  expect((await past("ls", "laptop")).out.split("\n").map((l) => l.trim())).toEqual(["deep/", "5 B  a.txt"])

  // Round trip of a multi-chunk file through get, streamed to a .part then renamed: no .part left behind.
  const big = crypto.getRandomValues(new Uint8Array(3 * 65536 + 123))
  writeFileSync(join(work, "big.bin"), big)
  expect((await past("put", "big.bin", "big.bin")).exit).toBe(0)
  expect((await past("get", "big.bin", join(work, "back.bin"))).exit).toBe(0)
  expect(Buffer.compare(readFileSync(join(work, "back.bin")), big)).toBe(0)
  expect(existsSync(join(work, ".back.bin.part"))).toBe(false)

  // Trash, newest first: backup's superseded a.txt, the removed hello.txt, the replaced same.txt; restore by path.
  expect((await past("trash")).out.split("\n").map((l) => l.replace(/\s+\(.*\)$/, "").trim())).toEqual(["3 B  /laptop/a.txt", "11 B  /moved/hello.txt", "11 B  /moved/same.txt"])
  expect((await past("restore", "moved/hello.txt")).exit).toBe(0)
  expect((await past("ls", "moved")).out.trim()).toBe("11 B  hello.txt")
  expect((await past("trash", "--empty")).out).toBe("2 files gone for good")
  expect((await past("trash")).out).toBe("the trash is empty")

  // A folder link a reader opens with the URL alone; a password link refuses without it; unshare kills the link.
  const url = (await past("share", "laptop")).out
  const m = url.match(/^(.*)\/s\/([0-9a-f]{32})#(.+)$/)!
  expect(m[1]).toBe(origin)
  const reader = await drive.mountShare(m[1], m[2], m[3])
  expect(Object.values(reader.link.files).map((f: { path: string }) => f.path).sort()).toEqual(["/a.txt", "/deep/b.txt"])
  expect(new TextDecoder().decode(await reader.get(`/o/${Object.values(reader.link.files)[0].o}`))).toMatch(/^(aaaa!|bbbb)$/)
  const pw = (await past("share", "laptop/a.txt", "hunter2")).out.match(/\/s\/([0-9a-f]{32})#(.+)$/)!
  await expect(drive.mountShare(origin, pw[1], pw[2])).rejects.toThrow("password required")
  expect(Object.values((await drive.mountShare(origin, pw[1], pw[2], "hunter2")).link.files).map((f: { path: string }) => f.path)).toEqual(["/a.txt"])
  expect((await past("shares")).out.split("\n").map((l) => l.split("  ").slice(0, 3).join("  "))).toEqual([`${m[2]}  /laptop  ${url}`, `${pw[1]}  1 file  (password)`])
  expect((await past("unshare", m[2])).out).toBe(`${m[2]} revoked`)
  await expect(drive.mountShare(m[1], m[2], m[3])).rejects.toThrow()
  expect((await past("shares")).out).not.toContain(m[2])

  // One device: the first opener is admitted (ip+ua), a second is told the link is used up.
  const one = (await past("share", "laptop/deep/b.txt", "", "1")).out.match(/\/s\/([0-9a-f]{32})#(.+)$/)!
  expect(Object.values((await drive.mountShare(origin, one[1], one[2])).link.files).map((f: { path: string }) => f.path)).toEqual(["/b.txt"])
  const other = await fetch(`${origin}/sign?method=GET&path=/share/${one[1]}`, { headers: { authorization: `Share ${one[1]}`, "user-agent": "another phone" } })
  expect([other.status, await other.json()]).toEqual([410, { error: "share used up" }])
  expect((await past("shares")).out).toContain(`${one[1]}  1 file  (1 device)`)

  // The device cache: a whole read keeps the sealed object; with the authorizer gone, listings and cached reads still
  // answer from ~/.cache/past, a never-read file and a write do not.
  expect((await past("get", "big.bin", join(work, "again.bin"))).exit).toBe(0)
  server.kill(); await server.exited
  expect((await past("ls")).out.split("\n").map((l) => l.trim())).toEqual(["laptop/", "moved/", "renamed/", "192.1 KB  big.bin"])
  expect((await past("get", "big.bin", join(work, "cached.bin"))).exit).toBe(0)
  expect(Buffer.compare(readFileSync(join(work, "cached.bin")), big)).toBe(0)
  expect((await past("get", "laptop/a.txt", join(work, "a.txt"))).err).toContain("/laptop/a.txt: not on this device")
  expect((await past("put", "hello.txt", "offline.txt")).exit).not.toBe(0)
  expect(existsSync(join(work, "a.txt"))).toBe(false)
  // Nothing decrypted on this disk: no file under the cache names a path of the drive.
  const leaking = readdirSync(cache, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name)).filter((f) => readFileSync(f).includes("big.bin"))
  expect(leaking).toEqual([])
})

// Takeout: a local zip, files and photos before videos, `--no-videos` leaves them; then the export read in place, as
// `--takeout --session` does it: parts discovered by `i=`, each read by Range, newest photos first, videos last.
test("import takeout: local zip photos first, then the export read by range, newest first", async () => {
  const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
  while (true) { try { if ((await fetch(`${origin}/health`)).ok) break } catch {} }
  const dir = mkdtempSync(join(tmpdir(), "takeout-"))
  const photo = crypto.getRandomValues(new Uint8Array(3000)), video = crypto.getRandomValues(new Uint8Array(70000))
  for (const [rel, bytes] of Object.entries({ "Takeout/Google Photos/Photos from 2023/a.jpg": photo, "Takeout/Google Photos/Photos from 2023/a.jpg.json": '{"photoTakenTime":{"timestamp":"1690000000"}}', "Takeout/Google Photos/Photos from 2023/v.mp4": video, "Takeout/Drive/doc.txt": "hello" })) {
    mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), bytes)
  }
  expect(Bun.spawnSync(["zip", "-r", "-q", "takeout.zip", "Takeout"], { cwd: dir }).exitCode).toBe(0)
  const zip = join(dir, "takeout.zip")
  try {
    expect((await past("import", zip, "--no-videos")).out).toContain("3 items in the export · 0 already on the drive · 1 videos left out (--no-videos)")
    expect((await past("ls", "photos/2023")).out.trim()).toBe("2.9 KB  a.jpg")
    expect((await past("get", "photos/2023/a.jpg", join(work, "a.jpg"))).exit).toBe(0)
    expect(Buffer.compare(readFileSync(join(work, "a.jpg")), photo)).toBe(0)
    expect(statSync(join(work, "a.jpg")).mtimeMs).toBe(1690000000000)
    expect((await past("ls", "gdrive")).out.trim()).toBe("5 B  doc.txt")
    expect((await past("import", zip, "--plan")).out.trim()).toMatch(new RegExp(`^missing 1 of 3 files \\(68.4 KB\\) +${zip}$`)) // the video; a.jpg, doc.txt and the sidecar bundle are there
    // A second part, newer photos in it, to see the order: a Range-serving origin stands in for Google's signed host,
    // naming the part it was asked for and answering past the last one the way Google does (500).
    const d2 = join(dir, "p2")
    const newer = crypto.getRandomValues(new Uint8Array(1500))
    mkdirSync(join(d2, "Takeout/Google Photos/Photos from 2024"), { recursive: true })
    mkdirSync(join(d2, "Takeout/Google Photos/Vacances"), { recursive: true })
    writeFileSync(join(d2, "Takeout/Google Photos/Photos from 2024/b.jpg"), newer)
    writeFileSync(join(d2, "Takeout/Google Photos/Vacances/b.jpg"), newer) // the same photo in an album: a name, not a copy
    expect(Bun.spawnSync(["zip", "-r", "-q", "part.zip", "Takeout"], { cwd: d2 }).exitCode).toBe(0)
    const parts = [zip, join(d2, "part.zip")]
    let cookie = "" // what the browser's profile sent to the export host, below
    const files = Bun.serve({ port: 0, fetch(req) {
      cookie = req.headers.get("cookie") ?? ""
      const url = new URL(req.url), i = Number(url.searchParams.get("i")), name = basename(url.pathname)
      if (!parts[i] || name !== `takeout-${String(i + 1).padStart(3, "0")}.zip`) return new Response(null, { status: 500 })
      const f = Bun.file(parts[i]!), m = req.headers.get("range")!.match(/^bytes=(\d+)-(\d*)$/)!
      const a = Number(m[1]), b = m[2] ? Number(m[2]) + 1 : f.size
      return new Response(f.slice(a, b), { status: 206, headers: { "content-range": `bytes ${a}-${b - 1}/${f.size}`, "content-disposition": `attachment; filename="${name}"` } })
    } })
    const at = join(work, "session.json")
    writeFileSync(at, JSON.stringify({ url: `http://127.0.0.1:${files.port}/download/takeout-001.zip?j=x&i=0&user=7`, jar: { "__Secure-1PSID": "s" } }))
    const run = await past("import", "--session", at)
    expect(run.exit).toBe(0)
    expect(run.out).toContain("2 parts")
    // The session from a Chromium profile on the disk, as `--takeout <browser> <profile>` reads one: the Cookies and History
    // SQLite files, values AES-128-CBC under the key Chromium documents for `--password-store=basic` (this fake browser has
    // no Keychain item, so that is the key), Chromium ≥ 130's domain hash in front of the value, the click in the download
    // chain, the session's age from the rows. `--url` names the local host in place of Google's; the jar must reach it.
    const profile = join(dir, "Fake-Browser", "Default")
    mkdirSync(profile, { recursive: true })
    const key = pbkdf2Sync("peanuts", "saltysalt", 1003, 16, "sha1")
    const seal = (host: string, value: string) => { const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " ")); return Buffer.concat([Buffer.from("v10"), c.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])), c.final()]) }
    const cookies = new Database(join(profile, "Cookies"))
    cookies.run("create table cookies (host_key text, name text, encrypted_value blob, last_update_utc integer)")
    const nowWebKit = (Date.now() + 11644473600e3) * 1e3
    cookies.run("insert into cookies values (?, ?, ?, ?)", [".google.com", "__Secure-1PSID", seal(".google.com", "from-profile"), nowWebKit])
    cookies.run("insert into cookies values (?, ?, ?, ?)", [".google.com", "SIDCC", seal(".google.com", "also"), nowWebKit])
    cookies.run("insert into cookies values (?, ?, ?, ?)", [".example.com", "other", seal(".example.com", "no"), nowWebKit])
    cookies.close()
    const history = new Database(join(profile, "History"))
    history.run("create table downloads_url_chains (id integer, url text)")
    history.run("insert into downloads_url_chains values (1, 'https://takeout-download.usercontent.google.com/download/takeout-001.zip?j=x&i=0&user=7')")
    history.close()
    const fromProfile = await past("import", join(dir, "Fake-Browser"), "Default", "--url", `http://127.0.0.1:${files.port}/download/takeout-001.zip?j=x&i=0&user=7`, "--plan")
    files.stop()
    expect([fromProfile.exit, fromProfile.err]).toEqual([0, expect.stringContaining("2 google.com cookies, last used 0 min ago")])
    expect(cookie).toContain("__Secure-1PSID=from-profile")
    expect(cookie).not.toContain("other")
    expect(run.out).toContain("5 items in the export · 2 already on the drive") // b.jpg, its album entry and the video; a.jpg and doc are there
    // Albums first, whole: b.jpg (in Vacances) and its entry are one phase, closed before the video's opens.
    expect(run.out.split("\n").filter((l) => /^[→✓] (album items|photos|videos|files)/.test(l)).map((l) => l.replace(/ in \d.*$/, ""))).toEqual([
      "→ album items · 2 · 1.5 KB", "✓ album items done · 2 · 1.5 KB", "→ videos · 1 · 68.4 KB", "✓ videos done · 1 · 68.4 KB",
    ])
    expect(run.out).toContain("1 album links")
    expect((await past("ls", "Albums/Vacances")).out.trim()).toBe("1.5 KB  b.jpg")
    expect((await past("get", "photos/2023/v.mp4", join(work, "v.mp4"))).exit).toBe(0)
    expect(Buffer.compare(readFileSync(join(work, "v.mp4")), video)).toBe(0)
    expect((await past("ls", "photos/2024")).out.trim()).toBe("1.5 KB  b.jpg")
    expect((await past("import", zip, "--plan")).out.trim()).toMatch(new RegExp(`^done +${zip}$`))
    // Two parts, both starting with the same archive_browser.html at the same offset (as Takeout parts do), one imported
    // and one not: --plan keeps them apart, with the album link the second one adds.
    const d3 = join(dir, "p3"); mkdirSync(join(d3, "Takeout/Google Photos/Album X"), { recursive: true }); mkdirSync(join(d3, "Takeout/Google Photos/Photos from 2025"), { recursive: true })
    writeFileSync(join(d3, "Takeout/archive_browser.html"), "<html>"); writeFileSync(join(dir, "Takeout/archive_browser.html"), "<html>")
    const c = crypto.getRandomValues(new Uint8Array(2000))
    writeFileSync(join(d3, "Takeout/Google Photos/Photos from 2025/c.jpg"), c); writeFileSync(join(d3, "Takeout/Google Photos/Album X/c.jpg"), c)
    for (const cwd of [dir, d3]) expect(Bun.spawnSync(["zip", "-q", "-D", "-r", "part.zip", "Takeout/archive_browser.html", "Takeout"], { cwd }).exitCode).toBe(0)
    const p1 = join(dir, "part.zip"), p2 = join(d3, "part.zip")
    const lines = (await past("import", p1, p2, "--plan")).out.trim().split("\n")
    expect(lines[0]).toMatch(new RegExp(`^missing 1 of 4 files \\(6 B\\), the sidecar bundle +${p1}$`)) // archive_browser.html is new to this zip name; the bundle is per zip
    expect(lines[1]).toMatch(new RegExp(`^missing 2 of 3 files \\(2.0 KB\\), 1 album links, the sidecar bundle +${p2}$`))
  } finally { server.kill(); rmSync(dir, { recursive: true, force: true }) }
})

test("sync never writes outside its folder, whatever a drive path says", async () => {
  const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
  while (true) { try { if ((await fetch(`${origin}/health`)).ok) break } catch {} }
  try {
    writeFileSync(join(work, "climb.txt"), "up")
    expect((await past("put", "climb.txt", "a/../../escape.txt")).exit).toBe(0)
    const mirror = join(work, "contained")
    const run = await past("sync", mirror)
    expect({ exit: run.exit, escaped: existsSync(join(work, "escape.txt")), said: run.err.includes("/a/../../escape.txt") }).toEqual({ exit: 0, escaped: false, said: true })
  } finally { server.kill() }
})

// STORE=webdav: the same drive on a WebDAV host (a Storage Box), the authorizer pumping every object through it. The host
// is this test's, in memory, answering what webdav.ts asks of one: MKCOL, PUT, GET with a Range, DELETE, PROPFIND Depth 1.
test("the same drive on a WebDAV store: login, put, get, ls, rm through the authorizer", async () => {
  const dav = new Map<string, Uint8Array>()
  const box = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const p = decodeURIComponent(new URL(req.url).pathname).replace(/^\/|\/$/g, "")
    if (req.method === "MKCOL") return new Response(null, { status: 201 })
    if (req.method === "PUT") { dav.set(p, new Uint8Array(await req.arrayBuffer())); return new Response(null, { status: 201 }) }
    if (req.method === "DELETE") return new Response(null, { status: dav.delete(p) ? 204 : 404 })
    if (req.method === "GET") {
      const b = dav.get(p)
      if (!b) return new Response(null, { status: 404 })
      const m = req.headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/)
      if (!m) return new Response(b)
      const a = Number(m[1]), z = Math.min(Number(m[2]), b.length - 1)
      return new Response(b.slice(a, z + 1), { status: 206, headers: { "content-range": `bytes ${a}-${z}/${b.length}` } })
    }
    if (req.method !== "PROPFIND") return new Response(null, { status: 405 })
    const prefix = p ? `${p}/` : ""
    const dirs = new Set<string>(), files: string[] = []
    for (const k of dav.keys()) { if (!k.startsWith(prefix)) continue; const i = k.indexOf("/", prefix.length); i < 0 ? files.push(k) : dirs.add(k.slice(0, i)) }
    if (p && !files.length && !dirs.size) return new Response(null, { status: 404 })
    const one = (href: string, dir: boolean, size = 0) => `<D:response><D:href>/${href}${dir ? "/" : ""}</D:href><D:propstat><D:prop>${dir ? "<D:resourcetype><D:collection/></D:resourcetype>" : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>`}</D:prop></D:propstat></D:response>`
    return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${one(p, true)}${[...dirs].map((d) => one(d, true)).join("")}${files.map((f) => one(f, false, dav.get(f)!.length)).join("")}</D:multistatus>`, { status: 207, headers: { "content-type": "application/xml" } })
  } })
  dav.set(".auth/state.json", new TextEncoder().encode(JSON.stringify({ recovery: { pub: "", envelope, proof, label: "recovery", counter: 0, at: 0 } })))
  const p2 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port2 = p2.port
  p2.stop(true)
  const cfg2 = mkdtempSync(join(tmpdir(), "past-cfg-dav-")), cache2 = mkdtempSync(join(tmpdir(), "past-cache-dav-"))
  const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "webdav", WEBDAV_URL: `http://127.0.0.1:${box.port}/`, WEBDAV_USER: "u", WEBDAV_PASS: "p", PORT: String(port2), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
  const run = async (...args: string[]) => { const c = Bun.spawn([...PAST, ...args], { cwd: work, env: { ...process.env, XDG_CONFIG_HOME: cfg2, XDG_CACHE_HOME: cache2 }, stdout: "pipe", stderr: "pipe" }); const [out, err] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text()]); return { out: out.trim(), err: err.trim(), exit: await c.exited } }
  try {
    let health = null
    while (!health) { try { const r = await fetch(`http://127.0.0.1:${port2}/health`); if (r.ok) health = await r.json() } catch {} }
    expect(health).toMatchObject({ ok: true, store: "webdav" })
    expect((await run("login", `http://127.0.0.1:${port2}`, code)).exit).toBe(0)
    writeFileSync(join(work, "box.txt"), "kept on the box")
    expect((await run("put", "box.txt", "trip/box.txt")).out).toBe("15 B  /trip/box.txt")
    expect((await run("ls", "trip")).out.trim()).toBe("15 B  box.txt")
    expect((await run("get", "trip/box.txt", join(work, "box-back.txt"))).exit).toBe(0)
    expect(readFileSync(join(work, "box-back.txt"), "utf8")).toBe("kept on the box")
    expect((await run("rm", "trip/box.txt")).exit).toBe(0)
    expect((await run("trash")).out).toContain("box.txt")
    const keys = [...dav.keys()].sort()
    expect([keys.some((k) => k.startsWith("o/")), keys.some((k) => k.startsWith("j/")), keys.includes(".auth/state.json")]).toEqual([true, true, true])
  } finally { server.kill(); box.stop(true); for (const d of [cfg2, cache2]) rmSync(d, { recursive: true, force: true }) }
})

// `past import --takeout` alone: Past's own window. Here a headless one, told to reach a takeout.google.com that is this
// test's (host rules, a fixed https port, a self-signed cert): the page sets the two cookies and "clicks" Download itself,
// a redirect to a part on the files host. The CLI takes the pair over the window's DevTools socket, cancels the download,
// closes the window and keeps the pair sealed under the drive's key: the second run opens no window at all.
test.skipIf(!CHROME)("import --takeout: Past's own window, the pair over DevTools, kept sealed for the next run", async () => {
  const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
  while (true) { try { if ((await fetch(`${origin}/health`)).ok) break } catch {} }
  const dir = mkdtempSync(join(tmpdir(), "takeout-own-"))
  mkdirSync(join(dir, "Takeout/Google Photos/Photos from 2022"), { recursive: true })
  writeFileSync(join(dir, "Takeout/Google Photos/Photos from 2022/w.jpg"), crypto.getRandomValues(new Uint8Array(1200)))
  expect(Bun.spawnSync(["zip", "-r", "-q", "part.zip", "Takeout"], { cwd: dir }).exitCode).toBe(0)
  const part = join(dir, "part.zip")
  let cookie = ""
  const files = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    cookie = req.headers.get("cookie") ?? ""
    const u = new URL(req.url)
    if (u.searchParams.get("i") !== "0" || basename(u.pathname) !== "takeout-001.zip") return new Response(null, { status: 500 })
    const f = Bun.file(part), m = req.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/)
    if (!m) return new Response(f, { headers: { "content-disposition": `attachment; filename="takeout-001.zip"` } }) // the browser's own download: whole
    const a = Number(m[1]), b = m[2] ? Number(m[2]) + 1 : f.size
    return new Response(f.slice(a, b), { status: 206, headers: { "content-range": `bytes ${a}-${b - 1}/${f.size}`, "content-disposition": `attachment; filename="takeout-001.zip"` } })
  } })
  expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-subj", "/CN=takeout.google.com", "-days", "1"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0)
  const google = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: { cert: Bun.file(join(dir, "cert.pem")), key: Bun.file(join(dir, "key.pem")) }, fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === "/manage") return new Response(`<meta http-equiv="refresh" content="0;url=/settings/takeout/download?i=0&j=x">`, { headers: [["content-type", "text/html"], ["set-cookie", "__Secure-1PSID=from-window; Domain=.google.com; Path=/; Secure; HttpOnly"], ["set-cookie", "__Secure-1PSIDTS=ts; Domain=.google.com; Path=/; Secure; HttpOnly"]] })
    if (u.pathname === "/settings/takeout/download") return Response.redirect(`http://127.0.0.1:${files.port}/download/takeout-001.zip?j=x&i=0&user=7`, 302)
    return new Response(null, { status: 404 })
  } })
  const launches = join(dir, "launches"), browser = join(dir, "browser.sh")
  writeFileSync(browser, `#!/bin/sh\necho x >> ${JSON.stringify(launches)}\nexec ${JSON.stringify(CHROME)} --headless=new --host-resolver-rules="MAP takeout.google.com 127.0.0.1" --testing-fixed-https-port=${google.port} --ignore-certificate-errors "$@"\n`, { mode: 0o755 })
  const own = async (...args: string[]) => { const p = Bun.spawn([...PAST, "import", ...args], { cwd: work, env: { ...process.env, XDG_CONFIG_HOME: cfg, XDG_CACHE_HOME: cache, PAST_BROWSER: browser }, stdout: "pipe", stderr: "pipe" }); const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); return { out: out.trim(), err: err.trim(), exit: await p.exited } }
  try {
    const first = await own("--plan")
    expect([first.exit, first.err.includes("a browser window is opening"), first.err.includes("1 parts"), first.out.includes("takeout-001.zip")]).toEqual([0, true, true, true])
    expect(cookie).toContain("__Secure-1PSID=from-window")
    expect([existsSync(join(cfg, "past/browser/session")), readFileSync(launches, "utf8").trim()]).toEqual([true, "x"])
    expect(readFileSync(join(cfg, "past/browser/session")).includes("from-window")).toBe(false) // sealed, not plain
    const again = await own("--plan")
    expect([again.exit, again.err.includes("1 parts"), again.err.includes("a browser window"), readFileSync(launches, "utf8").trim()]).toEqual([0, true, false, "x"])
  } finally { server.kill(); files.stop(true); google.stop(true); rmSync(dir, { recursive: true, force: true }) }
}, 60_000)

// `past mount`: the drive as a volume, through macOS's own WebDAV client (mount_webdav) — the one that will be picky
// about HEAD, Range, LOCK and content-length. A real mount in a temp dir; Ctrl-C (SIGINT) unmounts and cleans up.
test.skipIf(process.platform !== "darwin")("mount: Finder's client lists, reads and writes the drive; SIGINT unmounts", async () => {
  const server = Bun.spawn([...PAST, "serve"], { cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" })
  while (true) { try { if ((await fetch(`${origin}/health`)).ok) break } catch {} }
  const at = mkdtempSync(join(tmpdir(), "past-vol-"))
  writeFileSync(join(work, "vol.txt"), "through the volume")
  expect(await past("put", "vol.txt", "vol/vol.txt")).toMatchObject({ exit: 0 })
  const m = Bun.spawn([...PAST, "mount", at], { cwd: work, env: { ...process.env, XDG_CONFIG_HOME: cfg, XDG_CACHE_HOME: cache, PORT: "0" }, stdout: "pipe", stderr: "pipe" }) // PORT=0: the OS picks — a fixed one raced the run before it, still unmounting
  try {
    // Twenty seconds to say it mounted, else a failure that says what it did say: a bare timeout was all this gave.
    let said = ""
    const out = m.stdout.getReader(), until = Date.now() + 20_000
    while (!said.includes("mounted at") && Date.now() < until) {
      const r = await Promise.race([out.read(), Bun.sleep(until - Date.now()).then(() => null)])
      if (!r || r.done) break
      said += new TextDecoder().decode(r.value)
    }
    if (!said.includes("mounted at")) { m.kill(); throw new Error(`past mount, 20 s: ${JSON.stringify(said)} · stderr ${JSON.stringify(await new Response(m.stderr).text())}`) }
    expect(said).toContain(`mounted at ${at}`)
    expect(readdirSync(join(at, "vol"))).toEqual(["vol.txt"])
    expect(readFileSync(join(at, "vol", "vol.txt"), "utf8")).toBe("through the volume")
    writeFileSync(join(at, "vol", "from-finder.txt"), "saved in Finder")
    expect((await past("ls", "vol")).out.split("\n").map((l) => l.trim().split(/\s{2,}/).pop())).toEqual(["from-finder.txt", "vol.txt"])
    expect((await past("get", "vol/from-finder.txt", join(work, "from-finder.txt"))).exit).toBe(0)
    expect(readFileSync(join(work, "from-finder.txt"), "utf8")).toBe("saved in Finder")
  } finally {
    m.kill("SIGINT")
    await m.exited
    server.kill()
    expect(existsSync(join(at, "vol"))).toBe(false) // unmounted: the mount point is an empty dir again
    rmSync(at, { recursive: true, force: true })
  }
}, 60_000) // mount_webdav under a loaded machine: a minute, not thirty seconds
