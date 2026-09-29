// Crash reports: what a device sends after it crashed or threw (reporter.js, the page module the worker injects), kept
// 30 days in one Reports DO and read on fleet.past.app/reports behind Access. A report names its account by handle and
// carries the device's own numbers and log, scrubbed of the drive's content on the device before it leaves.
import { DurableObject } from "cloudflare:workers"
import { type Env } from "./account"

export type ReportsEnv = Env & { REPORTS: DurableObjectNamespace<Reports> }
type Row = { id: number; at: number; handle: string; version: string; shell: string; title: string; body: string }
const KEEP_MS = 30 * 86400e3
const PER_HANDLE_DAY = 10 // a device sends as many a day at most (reporter.js PER_DAY): a phone's day of crashes, whole
const BODY_MAX = 256 * 1024
const ROWS_MAX = 5000
// One bug, many reports: the same first line whatever its numbers (sizes, line:col drift, counts).
const group = (title: string) => title.replace(/\d+/g, "#")

export class Reports extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, handle TEXT NOT NULL, version TEXT NOT NULL, shell TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL)")
  }
  // False when this handle sent its share today.
  add(r: Omit<Row, "id">): boolean {
    const sql = this.ctx.storage.sql
    sql.exec("DELETE FROM reports WHERE at < ?", r.at - KEEP_MS)
    if (Number(sql.exec("SELECT count(*) AS n FROM reports WHERE handle = ? AND at > ?", r.handle, r.at - 86400e3).one().n) >= PER_HANDLE_DAY) return false
    sql.exec("INSERT INTO reports (at, handle, version, shell, title, body) VALUES (?, ?, ?, ?, ?, ?)", r.at, r.handle, r.version, r.shell, r.title, r.body)
    sql.exec("DELETE FROM reports WHERE id <= (SELECT id FROM reports ORDER BY id DESC LIMIT 1 OFFSET ?)", ROWS_MAX)
    return true
  }
  list(): Omit<Row, "body">[] {
    return [...this.ctx.storage.sql.exec<Omit<Row, "body">>("SELECT id, at, handle, version, shell, title FROM reports ORDER BY at DESC")]
  }
  one(id: number): string | null {
    return this.ctx.storage.sql.exec<{ body: string }>("SELECT body FROM reports WHERE id = ?", id).toArray()[0]?.body ?? null
  }
}

const reportsDO = (env: Env) => { const ns = (env as ReportsEnv).REPORTS; return ns.get(ns.idFromName("all")) }

// POST <apex>/<handle>/report: the scrubbed JSON reporter.js builds. The handle is one that exists (the worker checks).
export async function report(req: Request, env: Env, handle: string): Promise<Response> {
  const text = await req.text()
  if (text.length > BODY_MAX) return Response.json({ error: "too big" }, { status: 413 })
  let r: { v?: unknown; shell?: unknown; title?: unknown }
  try { r = JSON.parse(text) } catch { return Response.json({ error: "not JSON" }, { status: 400 }) }
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "")
  const ok = await reportsDO(env).add({ at: Date.now(), handle, version: str(r.v, 40), shell: str(r.shell, 20), title: str(r.title, 300), body: text })
  return ok ? new Response(null, { status: 204 }) : Response.json({ error: "enough for today" }, { status: 429 })
}

// fleet.past.app/reports: the groups, newest first — first line, count, accounts, versions, shells; /reports/<id> is one report.
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
const ago = (at: number) => { const m = Math.round((Date.now() - at) / 60e3); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d` }
export async function reportsPage(env: Env, url: URL): Promise<Response> {
  const id = /^\/reports\/(\d+)$/.exec(url.pathname)?.[1]
  if (id) {
    const body = await reportsDO(env).one(Number(id))
    return body == null ? Response.json({ error: "no such report" }, { status: 404 }) : new Response(JSON.stringify(JSON.parse(body), null, 1), { headers: { "content-type": "application/json; charset=utf-8" } })
  }
  const groups = new Map<string, Omit<Row, "body">[]>()
  for (const r of await reportsDO(env).list()) groups.set(group(r.title), [...(groups.get(group(r.title)) ?? []), r])
  const set = (rs: Omit<Row, "body">[], k: "handle" | "version" | "shell") => esc([...new Set(rs.map((r) => r[k]))].join(", "))
  const rows = [...groups.values()].map((rs) => `<tr><td>${rs.length}</td><td>${ago(rs[0]!.at)}</td><td>${esc(rs[0]!.title)}</td><td>${set(rs, "handle")}</td><td>${set(rs, "version")}</td><td>${set(rs, "shell")}</td><td>${rs.slice(0, 5).map((r) => `<a href="/reports/${r.id}">${r.id}</a>`).join(" ")}</td></tr>`).join("")
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Reports</title><style>body{font:14px system-ui;margin:24px}table{border-collapse:collapse}td,th{padding:6px 10px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}td:nth-child(3){max-width:60ch;word-break:break-word}</style><h1>Reports · 30 days</h1><table><tr><th>n</th><th>last</th><th>first line</th><th>accounts</th><th>versions</th><th>shells</th><th>reports</th></tr>${rows || `<tr><td colspan="7">None.</td></tr>`}</table>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
}
