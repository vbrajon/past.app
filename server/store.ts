// One store at a time (STORE=s3|fs|webdav). get/put/delete/list — the journal lists, not the driver.
// S3: /sign = presign, bytes client↔bucket. fs: bun pumps /o/ (the folder IS the host).
// webdav: bun for .auth state and /o/ (bare web); shells speak WebDAV after passkey (GET /store).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { S3Client } from "bun"
import { webdavStore } from "./webdav"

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

// Bun.file(dest).writer() does not truncate an existing file: a shorter overwrite
// (compacted .index, republished manifest) would keep the old tail and fail its GCM tag.
async function pumpFile(dest: string, body: ReadableStream<Uint8Array> | Uint8Array) {
  await Bun.write(dest, new Uint8Array())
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
  if (!process.env.DRIVE_ROOT) throw new Error("DRIVE_ROOT required")
  const root = resolve(process.env.DRIVE_ROOT)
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
export function openStore(): BlobStore {
  const kind = (process.env.STORE ?? "s3").toLowerCase()
  if (kind === "s3") return s3Store()
  if (kind === "fs") return fsStore()
  if (kind === "webdav") {
    const url = process.env.WEBDAV_URL
    const user = process.env.WEBDAV_USER
    const pass = process.env.WEBDAV_PASS
    if (!url || !user || !pass) throw new Error("WEBDAV_URL, WEBDAV_USER, WEBDAV_PASS required")
    return webdavStore({ url, user, pass })
  }
  throw new Error(`STORE=${kind} : s3 | fs | webdav`)
}

