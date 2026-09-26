// One store at a time (STORE=fs|webdav|s3). get/put/delete/list — the journal lists, not the driver.
// fs: the authorizer pumps /o/ (the folder IS the host). webdav: the authorizer for .auth state and /o/ (bare web);
// shells speak WebDAV after passkey (GET /store). s3: /sign = presign, bytes client↔bucket — s3.ts, Bun only.
import { createReadStream, createWriteStream, statSync } from "node:fs"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { Readable, type Writable } from "node:stream"
import { finished } from "node:stream/promises"
import { s3Store } from "./s3.ts"
import { webdavStore } from "./webdav.ts"

export type Method = "GET" | "PUT" | "DELETE"
export type Entry = { key: string; size: number; mtime: number }
export type StoreInfo = { kind: "s3" | "fs" } | { kind: "webdav"; url: string; user: string; pass: string }

export type BlobStore = {
  kind: "s3" | "fs" | "webdav"
  label: string
  info: StoreInfo
  get(key: string, range?: { start: number; end: number }): Promise<Response>
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array): Promise<void>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<Entry[]>
  sign?(method: Method, key: string, https: boolean): string
}

// A write stream truncates: a shorter overwrite (compacted .index, republished manifest) never keeps the old tail.
async function pumpFile(dest: string, body: ReadableStream<Uint8Array> | Uint8Array) {
  const w: Writable = createWriteStream(dest)
  if (body instanceof Uint8Array) w.end(body)
  else Readable.fromWeb(body).pipe(w)
  await finished(w)
}
// A file as a Response: whole, or the bytes of a range (206).
function fileResponse(p: string, range?: { start: number; end: number }) {
  let size: number
  try { size = statSync(p).size } catch { return new Response(null, { status: 404 }) }
  if (!range) return new Response(Readable.toWeb(createReadStream(p)), { headers: { "content-length": String(size) } })
  const end = Math.min(range.end, size - 1)
  return new Response(Readable.toWeb(createReadStream(p, { start: range.start, end })), { status: 206, headers: { "content-range": `bytes ${range.start}-${end}/${size}`, "content-length": String(end - range.start + 1) } })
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
    async get(key, range) { return fileResponse(pathOf(key), range) },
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
export async function openStore(): Promise<BlobStore> {
  const kind = (process.env.STORE ?? "fs").toLowerCase()
  if (kind === "fs") return fsStore()
  if (kind === "webdav") {
    const url = process.env.WEBDAV_URL
    const user = process.env.WEBDAV_USER
    const pass = process.env.WEBDAV_PASS
    if (!url || !user || !pass) throw new Error("WEBDAV_URL, WEBDAV_USER, WEBDAV_PASS required")
    return webdavStore({ url, user, pass })
  }
  if (kind === "s3") {
    try { return await s3Store() }
    catch (e) { throw new Error(`STORE=s3 runs under Bun (its S3 client); here: fs | webdav — ${e instanceof Error ? e.message : e}`) }
  }
  throw new Error(`STORE=${kind} : fs | webdav | s3`)
}

