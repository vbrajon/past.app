import type { BlobStore, Entry, StoreInfo } from "./store"

/** Hetzner Storage Box (and any WebDAV). Depth: infinity → 403; walk Depth: 1.
 *  `parallel` caps in-flight connections (a sub-account allows 10); a Worker isolate
 *  passes Infinity — its requests must not wait on each other's promises. */
export function webdavStore(opts: {
  url: string
  user: string
  pass: string
  info?: StoreInfo
  parallel?: number
}): BlobStore & { step(dir: string): Promise<{ files: Entry[]; dirs: string[] }> } {
  if (!opts.url || !opts.user || !opts.pass) throw new Error("WEBDAV_URL, WEBDAV_USER, WEBDAV_PASS required")
  const base = opts.url.replace(/\/$/, "")
  const { user, pass, parallel = 8 } = opts
  const headers = { authorization: `Basic ${btoa(`${user}:${pass}`)}` }
  let inflight = 0
  const wait: Array<() => void> = []
  const gate = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (inflight >= parallel) await new Promise<void>((r) => wait.push(r))
    inflight++
    try { return await fn() }
    finally { inflight--; wait.shift()?.() }
  }
  const href = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`
  const propfindBody = `<?xml version="1.0"?><propfind xmlns="DAV:"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>`
  const rootPath = new URL(base).pathname.replace(/^\//, "").replace(/\/$/, "")
  const relKey = (raw: string) => {
    let path = decodeURIComponent(raw.replace(/^https?:\/\/[^/]+/i, "").replace(/\/$/, ""))
    if (path.startsWith("/")) path = path.slice(1)
    if (rootPath && path.startsWith(rootPath + "/")) path = path.slice(rootPath.length + 1)
    else if (rootPath && path === rootPath) return ""
    return path
  }
  const mkcol = async (dir: string) => {
    let acc = ""
    for (const part of dir.split("/")) {
      acc = acc ? `${acc}/${part}` : part
      const r = await fetch(href(acc), { method: "MKCOL", headers })
      await r.body?.cancel()
    }
  }
  return {
    kind: "webdav",
    label: base,
    info: opts.info ?? { kind: "webdav", url: base, user, pass },
    async get(key, range) {
      return gate(async () => {
        const h = { ...headers }
        if (range) h.range = `bytes=${range.start}-${range.end}`
        const r = await fetch(href(key), { headers: h })
        if (r.status === 404) return new Response(null, { status: 404 })
        return r
      })
    },
    async put(key, body) {
      await gate(async () => {
        const slash = key.lastIndexOf("/")
        if (slash > 0) await mkcol(key.slice(0, slash))
        const init: RequestInit & { duplex: "half" } = {
          method: "PUT",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body,
          duplex: "half",
        }
        const r = await fetch(href(key), init)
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
        const out: Entry[] = []
        const queue = [target]
        const seen = new Set<string>()
        while (queue.length) {
          const dir = queue.pop()!
          if (seen.has(dir)) continue
          seen.add(dir)
          const { files, dirs } = await step(dir, prefix, target, false)
          out.push(...files)
          queue.push(...dirs)
        }
        return out
      })
    },
    // The measure's walk: every directory, dot ones too — parts under `o/.p/` are bytes on the box.
    step: (dir) => gate(() => step(dir, "", dir, true)),
  }
  // One directory, Depth 1: its files, and the directories under it for the caller to walk. A listing skips
  // dot directories (`o/.p/`, `.auth/`): nothing in them is a drive path, and one PROPFIND per part folder would be thousands.
  async function step(dir: string, prefix: string, target: string, hidden: boolean): Promise<{ files: Entry[]; dirs: string[] }> {
    const files: Entry[] = [], dirs: string[] = []
    const r = await fetch(dir ? href(dir) : base, {
      method: "PROPFIND",
      headers: { ...headers, Depth: "1", "content-type": "application/xml" },
      body: propfindBody,
    })
    if (r.status === 404) return { files, dirs }
    if (!r.ok) throw Object.assign(new Error(`webdav PROPFIND: ${r.status}`), { status: r.status })
    const xml = await r.text()
    for (const block of xml.split(/<[\w.-]*:?response[\s>]/i).slice(1)) {
      const raw = block.match(/<[\w.-]*:?href[^>]*>([^<]+)/i)?.[1]
      if (!raw) continue
      const path = relKey(raw)
      if (!path || path === dir) continue
      if (prefix && path !== target && !path.startsWith(prefix)) continue
      if (/<[\w.-]*:?collection\b/i.test(block)) { if (hidden || !path.split("/").pop()!.startsWith(".")) dirs.push(path); continue }
      files.push({
        key: path,
        size: Number(block.match(/<[\w.-]*:?getcontentlength[^>]*>([^<]+)/i)?.[1] ?? 0),
        mtime: Date.parse(block.match(/<[\w.-]*:?getlastmodified[^>]*>([^<]+)/i)?.[1] ?? "") || 0,
      })
    }
    return { files, dirs }
  }
}
