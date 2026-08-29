import type { BlobStore, Entry } from "./store"

/** Cloudflare R2 binding. No presign — authz mints /o/ caps, the DO pumps ciphertext. */
export function r2Store(bucket: {
  get(key: string): Promise<{ body: ReadableStream | null; size: number; uploaded: Date } | null>
  put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string): Promise<unknown>
  delete(key: string): Promise<unknown>
  list(opts: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; uploaded: Date }>
    truncated: boolean
    cursor?: string
  }>
}): BlobStore {
  return {
    kind: "s3",
    label: "r2:drive",
    info: { kind: "s3" },
    async get(key) {
      const o = await bucket.get(key)
      if (!o) return new Response(null, { status: 404 })
      return new Response(o.body, { headers: { "content-length": String(o.size) } })
    },
    async put(key, body) {
      await bucket.put(key, body)
    },
    async delete(key) {
      await bucket.delete(key)
    },
    async list(prefix) {
      const out: Entry[] = []
      let cursor: string | undefined
      do {
        const r = await bucket.list({ prefix, limit: 1000, cursor })
        for (const o of r.objects) out.push({ key: o.key, size: o.size, mtime: o.uploaded.getTime() })
        cursor = r.truncated ? r.cursor : undefined
      } while (cursor)
      return out
    },
  }
}
