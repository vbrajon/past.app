#!/usr/bin/env bun
// Stream local files → DRV1 → box WebDAV. No second copy on disk. Skip photo *.json.
// MK from env DRIVE_MK (base64url). Never logged.
import { readdir } from "node:fs/promises"

const CHUNK = 65536
const PARALLEL = Number(process.env.TRANSFERS ?? 8)
const PHOTOS = process.env.PHOTOS ?? "/Users/vbrajon/Downloads/PastDrive/supabase/storage/photos"
const GDRIVE = process.env.GDRIVE ?? "data/staging/gdrive"

type SealCtx = { fk: CryptoKey; i: number; header: Uint8Array }
type Job = { abs: string; drivePath: string }
type Entry = { path: string; size: number; mtime: number }

const b64u = {
  enc: (buf: Uint8Array) => Buffer.from(buf).toString("base64url"),
  dec: (s: string) => new Uint8Array(Buffer.from(s, "base64url")),
}
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const hex = (buf: Uint8Array) => [...buf].map((b) => b.toString(16).padStart(2, "0")).join("")
const sealedLen = (n: number) => 64 + n + Math.max(1, Math.ceil(n / CHUNK) || 1) * 16
function nonce(i: number, final: boolean) {
  const n = new Uint8Array(12)
  new DataView(n.buffer).setBigUint64(0, BigInt(i), true)
  n[11] = final ? 1 : 0
  return n
}

const mkB64 = process.env.DRIVE_MK
if (!mkB64) {
  console.error("DRIVE_MK missing")
  process.exit(1)
}
const mk = b64u.dec(mkB64)
if (mk.length !== 32) {
  console.error("DRIVE_MK must be 32 bytes")
  process.exit(1)
}

const base = (process.env.WEBDAV_URL ?? "").replace(/\/$/, "")
const user = process.env.WEBDAV_USER ?? ""
const pass = process.env.WEBDAV_PASS ?? ""
if (!base || !user || !pass) throw new Error("WEBDAV_* required")
const auth = { authorization: `Basic ${btoa(`${user}:${pass}`)}` }

async function mkcol(dir: string) {
  const r = await fetch(`${base}/${dir}`, { method: "MKCOL", headers: auth })
  await r.body?.cancel()
}
async function put(key: string, body: BodyInit, length: number) {
  const init: RequestInit & { duplex: "half" } = {
    method: "PUT",
    headers: { ...auth, "content-type": "application/octet-stream", "content-length": String(length) },
    body,
    duplex: "half",
  }
  const r = await fetch(`${base}/${key.split("/").map(encodeURIComponent).join("/")}`, init)
  if (!r.ok) throw new Error(`PUT ${key}: ${r.status}`)
  await r.body?.cancel()
}

async function beginSeal(): Promise<SealCtx> {
  const fileKeyRaw = crypto.getRandomValues(new Uint8Array(32))
  const mkKey = await crypto.subtle.importKey("raw", mk, "AES-GCM", false, ["encrypt"])
  const wrapNonce = crypto.getRandomValues(new Uint8Array(12))
  const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapNonce }, mkKey, fileKeyRaw))
  const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["encrypt"])
  return { fk, i: 0, header: concat(new TextEncoder().encode("DRV1"), wrapNonce, wrapped) }
}
async function sealChunk(ctx: SealCtx, plain: Uint8Array, final: boolean) {
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(ctx.i++, final) }, ctx.fk, plain))
}
async function encryptBytes(plain: Uint8Array) {
  const ctx = await beginSeal()
  const n = Math.max(1, Math.ceil(plain.length / CHUNK) || 1)
  const parts = [ctx.header]
  for (let i = 0, o = 0; i < n; i++, o += CHUNK) parts.push(await sealChunk(ctx, plain.subarray(o, o + CHUNK), i === n - 1))
  return concat(...parts)
}
function fileStream(path: string, size: number, ctx: SealCtx): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(ctx.header)
      const f = Bun.file(path)
      const n = Math.max(1, Math.ceil(size / CHUNK) || 1)
      let o = 0
      for (let i = 0; i < n; i++) {
        const end = Math.min(o + CHUNK, size)
        const buf = size === 0 ? new Uint8Array() : new Uint8Array(await f.slice(o, end).arrayBuffer())
        o = end
        controller.enqueue(await sealChunk(ctx, buf, i === n - 1))
      }
      controller.close()
    },
  })
}

const entries: Record<string, Entry> = {}
let done = 0, bytes = 0, t0 = Date.now()

async function putObject(abs: string, drivePath: string) {
  const st = Bun.file(abs)
  const size = st.size
  const mtime = (await st.stat()).mtime.getTime()
  const id = hex(crypto.getRandomValues(new Uint8Array(16)))
  const ctx = await beginSeal()
  await put(`o/${id}`, fileStream(abs, size, ctx), sealedLen(size))
  const rec = { op: "put", id, path: drivePath, size, mtime }
  const jk = `${Date.now()}-${hex(crypto.getRandomValues(new Uint8Array(6)))}`
  const j = await encryptBytes(new TextEncoder().encode(JSON.stringify(rec)))
  await put(`j/${jk}`, j, j.length)
  entries[id] = { path: drivePath, size, mtime }
  done++
  bytes += size
  if (done % 25 === 0) {
    const s = (Date.now() - t0) / 1000
    console.log(`${done} files ${(bytes / 1024 ** 3).toFixed(3)} GiB ${(bytes / s / 1024 ** 2).toFixed(2)} MiB/s`)
  }
}

async function walk(root: string, prefix: string, skipJson: boolean) {
  const out: Job[] = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()!
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (d.name === ".DS_Store") continue
      const abs = `${dir}/${d.name}`
      if (d.isDirectory()) { stack.push(abs); continue }
      if (skipJson && d.name.endsWith(".json")) continue
      out.push({ abs, drivePath: `${prefix}/${abs.slice(root.length + 1)}` })
    }
  }
  return out
}

async function pool(items: Job[], n: number, fn: (x: Job) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++])
  }))
}

await mkcol("o")
await mkcol("j")
const photos = await walk(PHOTOS, "/photos", true)
const gdrive = await walk(GDRIVE, "/gdrive", false)
const jobs = [...photos, ...gdrive]
console.log(`queue ${photos.length} photos + ${gdrive.length} gdrive = ${jobs.length} (json skipped)`)
await pool(jobs, PARALLEL, (j) => putObject(j.abs, j.drivePath))

const version = `${Date.now()}-${hex(crypto.getRandomValues(new Uint8Array(6)))}`
const idx = new TextEncoder().encode(JSON.stringify({ version, entries }))
const gz = new Uint8Array(await new Response(new Blob([idx]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
const sealedIdx = await encryptBytes(gz)
await put(".index", sealedIdx, sealedIdx.length)
const s = (Date.now() - t0) / 1000
console.log(`done ${done} files ${(bytes / 1024 ** 3).toFixed(3)} GiB in ${s.toFixed(0)}s ${(bytes / s / 1024 ** 2).toFixed(2)} MiB/s`)
