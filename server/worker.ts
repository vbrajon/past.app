import { createAuthz, PAGE, pruneExpired, type AuthzKv } from "./authz"
import { webdavStore } from "./webdav"

export type Env = {
  ASSETS: Fetcher
  AUTHZ: DurableObjectNamespace
  WEBDAV_URL?: string
  WEBDAV_USER?: string
  WEBDAV_PASS?: string
}

const DRIVE = "drive.past.app"

export class Authz {
  private impl?: Promise<(req: Request) => Promise<Response>>
  private readonly kv: AuthzKv
  constructor(readonly ctx: DurableObjectState, readonly env: Env) {
    this.kv = {
      get: (key) => this.ctx.storage.get(key),
      put: (key, value) => this.ctx.storage.put(key, value),
      delete: (key) => this.ctx.storage.delete(key),
      take: (key) => this.ctx.storage.transaction(async (txn) => {
        const v = await txn.get(key)
        if (v !== undefined) await txn.delete(key)
        return v
      }),
      list: async (prefix, limit = 64) => {
        const m = await this.ctx.storage.list({ prefix, limit })
        return [...m.keys()]
      },
    }
  }
  async fetch(req: Request) {
    const host = new URL(req.url).hostname
    this.impl ??= createAuthz({
      store: webdavStore({
        url: this.env.WEBDAV_URL ?? "",
        user: this.env.WEBDAV_USER ?? "",
        pass: this.env.WEBDAV_PASS ?? "",
        info: { kind: "fs" },
      }),
      origins: [`https://${DRIVE}`],
      kv: this.kv,
      serveWww: async (pathname) => {
        const url = new URL(pathname, `https://${host}`)
        if (PAGE[url.pathname]) url.pathname = "/index.html"
        else if (url.pathname.endsWith("/")) url.pathname += "index.html" // /marketing/, /design/
        const r = await this.env.ASSETS.fetch(new Request(url))
        return r.status === 404 ? null : r
      },
    })
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(Date.now() + 60_000)
    return (await this.impl)(req)
  }
  async alarm() {
    await pruneExpired(this.kv)
    await this.ctx.storage.setAlarm(Date.now() + 60_000)
  }
}

export default {
  fetch(req: Request, env: Env) {
    const url = new URL(req.url)
    if (url.hostname === "box.past.app") {
      url.hostname = DRIVE
      return Response.redirect(url.toString(), 308)
    }
    return env.AUTHZ.get(env.AUTHZ.idFromName("drive")).fetch(req)
  },
}
