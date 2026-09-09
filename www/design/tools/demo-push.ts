// Mirror the local demo drive (design/tools/data/demo) onto the hosted demo: its own Storage Box sub-account, like every account.
//   DEMO_URL=https://u…-sub…​.your-storagebox.de DEMO_USER=u…-sub… DEMO_PASS=… bun design/tools/demo-push.ts
// Idempotent: PUTs every local file (objects are immutable, the rest is small), then deletes remote files the local
// drive no longer has, so a re-seed lands exactly.
import { readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "data", "demo")
const { DEMO_URL, DEMO_USER, DEMO_PASS } = process.env
if (!DEMO_URL || !DEMO_USER || !DEMO_PASS) throw new Error("DEMO_URL, DEMO_USER, DEMO_PASS required")
const base = DEMO_URL.replace(/\/$/, "")
const headers = { authorization: `Basic ${btoa(`${DEMO_USER}:${DEMO_PASS}`)}` }
const href = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`

const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [relative(ROOT, join(dir, n))]))
const local = walk(ROOT)

// Remote listing: Depth 1 per directory (the box refuses Depth: infinity).
async function list(dir: string): Promise<string[]> {
  const r = await fetch(dir ? href(dir) : base, { method: "PROPFIND", headers: { ...headers, Depth: "1" } })
  if (r.status === 404) return []
  const xml = await r.text()
  const out: string[] = []
  for (const block of xml.split(/<[\w.-]*:?response[\s>]/i).slice(1)) {
    const raw = block.match(/<[\w.-]*:?href[^>]*>([^<]+)/i)?.[1]
    if (!raw) continue
    let path = decodeURIComponent(raw.replace(/^https?:\/\/[^/]+/i, "")).replace(/\/$/, "")
    const root = new URL(base).pathname.replace(/\/$/, "")
    path = path.startsWith(root) ? path.slice(root.length).replace(/^\//, "") : path.replace(/^\//, "")
    if (!path || path === dir) continue
    if (/<[\w.-]*:?collection\b/i.test(block)) out.push(...(await list(path)))
    else out.push(path)
  }
  return out
}

const dirs = new Set<string>()
for (const f of local) { const d = f.split("/").slice(0, -1).join("/"); if (d) dirs.add(d) }
await fetch(base, { method: "MKCOL", headers })
for (const d of [...dirs].sort()) await fetch(href(d), { method: "MKCOL", headers })

let n = 0
const put = async (f: string) => {
  const r = await fetch(href(f), { method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: Bun.file(join(ROOT, f)) })
  if (!r.ok) throw new Error(`PUT ${f}: ${r.status}`)
  if (++n % 50 === 0) console.log(`${n}/${local.length}`)
}
let i = 0
await Promise.all(Array.from({ length: 6 }, async () => { while (i < local.length) await put(local[i++]!) }))

const remote = await list("")
const stale = remote.filter((k) => !local.includes(k))
for (const k of stale) await fetch(href(k), { method: "DELETE", headers })
console.log(`pushed ${local.length} files, removed ${stale.length} stale → ${base}`)
