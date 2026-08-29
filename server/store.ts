// One store at a time (STORE=s3|fs|webdav). get/put/delete/list — the journal lists, not the driver.
// S3: /sign = presign, bytes client↔bucket. fs: bun pumps /o/ (the folder IS the host).
// webdav: bun for .auth state and /o/ (bare web); shells speak WebDAV after passkey (GET /store).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { S3Client } from "bun"

export type Method = "GET" | "PUT" | "DELETE"
export type Entry = { key: string; size: number; mtime: number }
export type StoreInfo = { kind: "s3" | "fs" } | { kind: "webdav"; url: string; user: string; pass: string }

export type BlobStore = {
  kind: "s3" | "fs" | "webdav"
  label: string
  info: StoreInfo
  get(key: string): Promise<Response>
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array): Promise<void>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<Entry[]>
  sign?(method: Method, key: string, https: boolean): string
}

const capSecret = randomBytes(32)

export function mintCap(method: Method, key: string): string {
  const e = String(Date.now() + 300_000)
  const s = createHmac("sha256", capSecret).update(`${method}\n${key}\n${e}`).digest("base64url")
  return `/o/${key.split("/").map(encodeURIComponent).join("/")}?m=${method}&e=${e}&s=${s}`
}

export function checkCap(method: string, key: string, e: string | null, s: string | null) {
  if (!e || !s || Number(e) < Date.now()) throw Object.assign(new Error("expired"), { status: 401 })
  const want = createHmac("sha256", capSecret).update(`${method}\n${key}\n${e}`).digest("base64url")
  const a = Buffer.from(want), b = Buffer.from(s)
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw Object.assign(new Error("bad cap"), { status: 403 })
}

async function pumpFile(dest: string, body: ReadableStream<Uint8Array> | Uint8Array) {
  const w = Bun.file(dest).writer()
  if (body instanceof Uint8Array) w.write(body)
  else for await (const chunk of body) w.write(chunk)
  await w.end()
}

function s3Store(): BlobStore {
  const bucket = process.env.S3_BUCKET ?? "minidrive"
  const endpoint = process.env.S3_ENDPOINT ?? "http://localhost:9000"
  const creds = {
    bucket, endpoint, region: process.env.S3_REGION ?? "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "minioadmin",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "minioadmin",
  }
  const s3 = new S3Client(creds)
  const pub = new S3Client({ ...creds, endpoint: process.env.S3_PUBLIC_ENDPOINT ?? "https://drive.localhost" })
  return {
    kind: "s3", label: `${bucket}@${endpoint}`, info: { kind: "s3" },
    async get(key) {
      const f = s3.file(key)
      if (!(await f.exists())) return new Response(null, { status: 404 })
      return new Response(f.stream())
    },
    async put(key, body) {
      if (body instanceof Uint8Array) { await s3.file(key).write(body); return }
      const w = s3.file(key).writer()
      for await (const chunk of body) w.write(chunk)
      await w.end()
    },
    async delete(key) { await s3.file(key).delete() },
    async list(prefix) {
      const out: Entry[] = []
      let token: string | undefined
      do {
        const r = await s3.list({ prefix, maxKeys: 1000, continuationToken: token })
        for (const o of r.contents ?? []) {
          if (o.key) out.push({ key: o.key, size: o.size ?? 0, mtime: Date.parse(o.lastModified ?? "") || 0 })
        }
        token = r.isTruncated ? r.nextContinuationToken : undefined
      } while (token)
      return out
    },
    sign(method, key, https) {
      return (https ? pub : s3).file(key).presign({ method, expiresIn: 300 })
    },
  }
}

function fsStore(): BlobStore {
  const root = resolve(process.env.DRIVE_ROOT ?? ".data")
  const pathOf = (key: string) => {
    if (key.split("/").some((s) => s === "" || s === "." || s === "..")) {
      throw Object.assign(new Error("invalid path"), { status: 403 })
    }
    const p = resolve(root, key)
    if (p !== root && !p.startsWith(root + sep)) throw Object.assign(new Error("invalid path"), { status: 403 })
    return p
  }
  return {
    kind: "fs", label: root, info: { kind: "fs" },
    async get(key) {
      const f = Bun.file(pathOf(key))
      if (!(await f.exists())) return new Response(null, { status: 404 })
      return new Response(f)
    },
    async put(key, body) {
      const p = pathOf(key)
      await mkdir(dirname(p), { recursive: true })
      await pumpFile(p, body)
    },
    async delete(key) { await rm(pathOf(key), { force: true }) },
    async list(prefix) {
      const out: Entry[] = []
      const start = prefix ? pathOf(prefix.replace(/\/$/, "")) : root
      const walk = async (dir: string) => {
        let ents
        try { ents = await readdir(dir, { withFileTypes: true }) }
        catch (e) {
          if (e && typeof e === "object" && "code" in e && e.code === "ENOENT") return
          throw e
        }
        for (const ent of ents) {
          const p = join(dir, ent.name)
          if (ent.isDirectory()) await walk(p)
          else if (ent.isFile()) {
            const s = await stat(p)
            out.push({ key: relative(root, p).split(sep).join("/"), size: s.size, mtime: s.mtimeMs })
          }
        }
      }
      await walk(start)
      return out
    },
  }
}

function webdavStore(): BlobStore {
  const url = process.env.WEBDAV_URL
  const user = process.env.WEBDAV_USER
  const pass = process.env.WEBDAV_PASS
  if (!url || !user || !pass) throw new Error("WEBDAV_URL, WEBDAV_USER, WEBDAV_PASS required")
  const base = url.replace(/\/$/, "")
  const headers = { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` }
  let inflight = 0
  const wait: Array<() => void> = []
  const gate = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (inflight >= 8) await new Promise<void>((r) => wait.push(r))
    inflight++
    try { return await fn() }
    finally { inflight--; wait.shift()?.() }
  }
  const href = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`
  const mkcol = async (dir: string) => {
    let acc = ""
    for (const part of dir.split("/")) {
      acc = acc ? `${acc}/${part}` : part
      const r = await fetch(href(acc), { method: "MKCOL", headers })
      await r.body?.cancel()
    }
  }
  return {
    kind: "webdav", label: base, info: { kind: "webdav", url: base, user, pass },
    async get(key) {
      return gate(async () => {
        const r = await fetch(href(key), { headers })
        if (r.status === 404) return new Response(null, { status: 404 })
        return r
      })
    },
    async put(key, body) {
      await gate(async () => {
        const slash = key.lastIndexOf("/")
        if (slash > 0) await mkcol(key.slice(0, slash))
        const r = await fetch(href(key), {
          method: "PUT",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body,
          // @ts-expect-error duplex required for a streaming body
          duplex: "half",
        })
        if (!r.ok) throw Object.assign(new Error(`webdav PUT ${key}: ${r.status}`), { status: r.status })
        await r.body?.cancel()
      })
    },
    async delete(key) {
      await gate(async () => {
        const r = await fetch(href(key), { method: "DELETE", headers })
        if (!r.ok && r.status !== 404) throw Object.assign(new Error(`webdav DELETE ${key}: ${r.status}`), { status: r.status })
      })
    },
    async list(prefix) {
      return gate(async () => {
        const target = prefix.replace(/\/$/, "")
        const r = await fetch(target ? href(target) : base, {
          method: "PROPFIND",
          headers: { ...headers, depth: "infinity", "content-type": "application/xml" },
          body: `<?xml version="1.0"?><propfind xmlns="DAV:"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>`,
        })
        if (r.status === 404) return []
        if (!r.ok) throw Object.assign(new Error(`webdav PROPFIND: ${r.status}`), { status: r.status })
        const xml = await r.text()
        const out: Entry[] = []
        const rootPath = new URL(base).pathname.replace(/^\//, "").replace(/\/$/, "")
        for (const block of xml.split(/<[\w.-]*:?response[\s>]/i).slice(1)) {
          if (/<[\w.-]*:?collection\b/i.test(block)) continue
          const raw = block.match(/<[\w.-]*:?href[^>]*>([^<]+)/i)?.[1]
          if (!raw) continue
          let path = decodeURIComponent(raw.replace(/^https?:\/\/[^/]+/i, "").replace(/\/$/, ""))
          if (path.startsWith("/")) path = path.slice(1)
          if (rootPath && path.startsWith(rootPath + "/")) path = path.slice(rootPath.length + 1)
          else if (rootPath && path === rootPath) continue
          if (!path || path === target) continue
          if (prefix && path !== target && !path.startsWith(prefix)) continue
          out.push({
            key: path,
            size: Number(block.match(/<[\w.-]*:?getcontentlength[^>]*>([^<]+)/i)?.[1] ?? 0),
            mtime: Date.parse(block.match(/<[\w.-]*:?getlastmodified[^>]*>([^<]+)/i)?.[1] ?? "") || 0,
          })
        }
        return out
      })
    },
  }
}

export function openStore(): BlobStore {
  const kind = (process.env.STORE ?? "s3").toLowerCase()
  if (kind === "s3") return s3Store()
  if (kind === "fs") return fsStore()
  if (kind === "webdav") return webdavStore()
  throw new Error(`STORE=${kind} : s3 | fs | webdav`)
}

