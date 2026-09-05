// Hetzner Cloud API, Storage Box endpoints. Three verbs: list boxes, create a
// sub-account (its own WebDAV host and 10-connection pool), delete one.
const API = "https://api.hetzner.com/v1"

export type Box = { id: number; name: string; cap: number; used: number; limit: number }
export type Subaccount = { id: number; username: string; server: string }

type StorageBoxJson = { id: number; name: string; storage_box_type: { size: number; subaccounts_limit: number }; stats: { size_data: number } }
type ActionJson = { action: { id: number; status: "running" | "success" | "error"; error: { message: string } | null } }

export function hetzner(token: string) {
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!r.ok) throw Object.assign(new Error(`hetzner ${method} ${path}: ${r.status} ${await r.text()}`), { status: 502 })
    return r.json() as Promise<T>
  }
  async function settle(actionId: number): Promise<void> {
    for (let i = 0; i < 60; i++) {
      const { action } = await api<ActionJson>("GET", `/storage_boxes/actions/${actionId}`)
      if (action.status === "success") return
      if (action.status === "error") throw Object.assign(new Error(`hetzner action ${actionId}: ${action.error?.message}`), { status: 502 })
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 1000)
      await promise
    }
    throw Object.assign(new Error(`hetzner action ${actionId}: still running`), { status: 504 })
  }
  return {
    async boxes(): Promise<Box[]> {
      const { storage_boxes } = await api<{ storage_boxes: StorageBoxJson[] }>("GET", "/storage_boxes?per_page=50")
      return storage_boxes.map((b) => ({ id: b.id, name: b.name, cap: b.storage_box_type.size, used: b.stats.size_data, limit: b.storage_box_type.subaccounts_limit }))
    },
    // Home directory is created with the sub-account; WebDAV only, reachable from the Worker.
    async createSubaccount(box: number, handle: string, password: string): Promise<Subaccount> {
      const created = await api<{ subaccount: { id: number } } & ActionJson>("POST", `/storage_boxes/${box}/subaccounts`, {
        home_directory: `t/${handle}`,
        password,
        name: handle,
        access_settings: { reachable_externally: true, webdav_enabled: true, samba_enabled: false, ssh_enabled: false, readonly: false },
      })
      await settle(created.action.id)
      const { subaccount } = await api<{ subaccount: Subaccount }>("GET", `/storage_boxes/${box}/subaccounts/${created.subaccount.id}`)
      return { id: subaccount.id, username: subaccount.username, server: subaccount.server }
    },
    async deleteSubaccount(box: number, id: number): Promise<void> {
      const { action } = await api<ActionJson>("DELETE", `/storage_boxes/${box}/subaccounts/${id}`)
      await settle(action.id)
    },
  }
}
