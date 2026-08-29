import { createAuthz, PAGE, pruneExpired, type AuthzKv } from "./authz"
import { r2Store } from "./r2"

export type Env = {
  R2: R2Bucket
  ASSETS: Fetcher
  AUTHZ: DurableObjectNamespace
  ORIGINS: string
}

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
    this.impl ??= createAuthz({
      store: r2Store(this.env.R2),
      origins: this.env.ORIGINS.split(",").map((s) => s.trim()),
      kv: this.kv,
      serveWww: async (pathname) => {
        const url = new URL(pathname, "https://drive.past.app")
        if (PAGE[url.pathname]) url.pathname = "/index.html"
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
    return env.AUTHZ.get(env.AUTHZ.idFromName("drive")).fetch(req)
  },
}
