#!/usr/bin/env bun
// past: the drive from a terminal, and the self-host server. `drive.js` under Bun, the page's own code: recover, index + journal, decrypt.
//   past login <origin> <code>   the code from the page: palette › Add a computer. Kept in ~/.config/past, 0600.
//   past ls [path]               folders and files under a path
//   past get <path> [dest]       one file, decrypted here
//   past export <dir>            every file, decrypted into a folder: what Leaving promises
//   past logout                  forget the code (revoke it from Devices too)
//   past serve                   the authorizer + the page on this machine: STORE=fs|s3|webdav, DRIVE_ROOT, PORT, ORIGINS, TLS_CERT/TLS_KEY
// The code is a recovery code tied to the passkey that minted it: full access, like an ssh key. Tokens last an hour;
// drive.js re-mints them from the code on 401 (`_deviceCode`), so a long export never stops.
// `serve` never reaches the hosting layer: what past.app adds (accounts, fleet, signup) is a directory this binary does not know.
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { drive } from "../drive.js"
import { createAuthz, PAGE } from "../server/authz"
import { openStore } from "../server/store"

type Entry = { o: string; path: string; size: number; mtime: number }
const HOME = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "past")
const SESSION = join(HOME, "session.json")

function usage(): never {
  console.error("usage: past login <origin> <code> | ls [path] | get <path> [dest] | export <dir> | logout | serve")
  process.exit(2)
}

async function serve() {
  const PORT = Number(process.env.PORT ?? 8090)
  const ORIGINS = (process.env.ORIGINS ?? process.env.ORIGIN ?? `http://localhost:${PORT},https://localhost,https://drive.localhost`).split(",").map((s) => s.trim())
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
    if (pathname.endsWith("/")) pathname += "index.html" // /design/deck/, /design/marketing/
    const rel = PAGE[pathname] ? "index.html" : decodeURIComponent(pathname.slice(1))
    if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\0")) return null
    const file = Bun.file(`${WWW}${rel}`)
    if (!(await file.exists())) return null
    const ext = rel.split(".").pop() ?? ""
    // GOOGLE_CLIENT_ID + GOOGLE_API_KEY: this origin's own Google Cloud client → "Import from Google Drive" on the page.
    if (rel === "index.html" && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_API_KEY) {
      const html = (await file.text()).replace("</head>", `  <meta name="google" content="${process.env.GOOGLE_CLIENT_ID} ${process.env.GOOGLE_API_KEY}">\n</head>`)
      return new Response(html, { headers: { "content-type": MIME.html, "cache-control": "no-cache" } })
    }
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

async function open() {
  if (!existsSync(SESSION)) { console.error("not logged in: past login <origin> <code>"); process.exit(1) }
  const { origin, code } = JSON.parse(readFileSync(SESSION, "utf8"))
  drive.origin = origin
  drive._deviceCode = code
  await drive.recover(code)
  const res = await drive.loadDrive()
  // The same rule as the page: compact when the delta grew, at least once a day. Every device keeps the drive healthy.
  const today = new Date().toISOString().slice(0, 10)
  if (!res.hadIndex || res.delta >= 50 || res.maintAt !== today) {
    await drive.compact({ entries: res.entries, tomb: res.tomb, shares: res.shares, trash: res.trash, maintAt: res.maintAt }, res.version).catch(() => {})
  }
  return Object.values(res.entries as Record<string, Entry>).sort((a, b) => a.path.localeCompare(b.path))
}

function pretty(n: number) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`
}

async function save(e: Entry, dest: string) {
  const plain = await drive.get(`/o/${e.o}`)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, plain)
  if (e.mtime) utimesSync(dest, new Date(), new Date(e.mtime))
}

const [cmd, ...args] = process.argv.slice(2)
switch (cmd) {
  case "login": {
    const [origin, code] = args
    if (!origin || !code) usage()
    drive.origin = origin.replace(/\/$/, "")
    await drive.recover(code) // a bad code or origin fails here, nothing is kept
    mkdirSync(HOME, { recursive: true })
    writeFileSync(SESSION, JSON.stringify({ origin: drive.origin, code: drive.normalizeCode(code) }))
    chmodSync(SESSION, 0o600)
    console.log(`logged in to ${drive.origin}`)
    break
  }
  case "logout": {
    if (existsSync(SESSION)) unlinkSync(SESSION)
    console.log("logged out; revoke the code from Devices on the page")
    break
  }
  case "ls": {
    const at = (args[0] ?? "/").replace(/\/$/, "") || ""
    const entries = await open()
    const folders = new Set<string>()
    const files: Entry[] = []
    for (const e of entries) {
      if (!e.path.startsWith(at + "/")) continue
      const rest = e.path.slice(at.length + 1)
      const i = rest.indexOf("/")
      if (i < 0) files.push(e); else folders.add(rest.slice(0, i))
    }
    for (const f of [...folders].sort()) console.log(`${"".padStart(10)}  ${f}/`)
    for (const e of files) console.log(`${pretty(e.size).padStart(10)}  ${e.path.slice(at.length + 1)}`)
    break
  }
  case "get": {
    const [path, dest] = args
    if (!path) usage()
    const e = (await open()).find((x) => x.path === path)
    if (!e) { console.error(`no such file: ${path}`); process.exit(1) }
    await save(e, dest ?? path.split("/").pop()!)
    break
  }
  case "export": {
    const [dir] = args
    if (!dir) usage()
    const entries = await open()
    let n = 0, bytes = 0, skipped = 0
    const todo = entries.filter((e) => {
      const dest = join(dir, e.path)
      if (existsSync(dest) && statSync(dest).size === e.size) { skipped++; return false } // already there, same size
      return true
    })
    const total = todo.reduce((s, e) => s + e.size, 0)
    const workers = Array.from({ length: 4 }, async () => {
      for (let e = todo.shift(); e; e = todo.shift()) {
        await save(e, join(dir, e.path))
        n++; bytes += e.size
        process.stderr.write(`\r${n} files · ${pretty(bytes)} of ${pretty(total)}   `)
      }
    })
    await Promise.all(workers)
    console.error(`\n${n} files exported to ${dir}${skipped ? `, ${skipped} already there` : ""}`)
    break
  }
  case "serve": await serve(); break
  default: usage()
}
