// S3 (MinIO, R2, AWS): /sign = presign, bytes client↔bucket. Bun's own S3 client, so this store runs under Bun only:
// the "bun" module is loaded when the store is opened, never at import, so fs and webdav run under Node untouched.
import type { BlobStore, Entry } from "./store.ts"

export async function s3Store(): Promise<BlobStore> {
  // Loaded here, not at the top: "bun" does not exist under Node, and a static import would be hoisted into the bundle.
  const { S3Client } = await import("bun")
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
    async get(key, range) {
      const f = s3.file(key)
      if (!(await f.exists())) return new Response(null, { status: 404 })
      if (!range) return new Response(f.stream())
      const buf = await f.slice(range.start, range.end + 1).arrayBuffer()
      return new Response(buf, { status: 206, headers: { "content-range": `bytes ${range.start}-${range.end}/*`, "content-length": String(buf.byteLength) } })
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
