import { Database } from "bun:sqlite"
import { afterAll, expect, mock, test } from "bun:test"

// The page's modules, as the worker serves them beside reporter.js (./app.js is <handle>/app.js there).
const DAY = 86400e3
const now = Date.now()
const iso = (ago: number) => new Date(now - ago).toISOString()
const shellReport = {
  cpu: { app: 12, device: 30, cores: 6 }, ram: { app: 180, available: 320, device: 5760 }, thermal: "nominal", lowPower: false, metrics: null, crashes: [] as unknown[],
  log: [
    `${iso(8 * DAY)} page /ann error old`,
    `${iso(50e3)} page /ann reject TypeError: Load failed https://u7-sub1.box/ann/o/Photos/2024/Mom%20birthday.jpg?sig=abc123`,
    `${iso(40e3)} page /ann error Importing binding name 'shares' is not found @seek.js:552`,
    `${iso(30e3)} page /ann queue flush: PUT /Photos/Trip to Rome/IMG_0042.HEIC refused, folder "Trip to Rome", can't write IMG_0043.HEIC, token 3f9a8c7e6d5b4a39281706f5e4d3c2b1, from ann@mail.com`,
    `${iso(20e3)} page /ann error x is undefined load@https://past.app/ann/apps/photos/seek.js:552:10 at dav (https://u7-sub1.box/ann/o/a/b?x=1)`,
    `${iso(10e3)} webcontent gone footprint=1880MB available=320MB`,
  ],
}
const apps: Record<string, { act(a: string): boolean }> = {}
mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }))
mock.module("../app.js", () => ({ painted: {}, render() {}, register: (name: string, app: never) => { apps[name] = app }, version: { v: "abc1234" } }))
mock.module("../apps/settings.js", () => ({ readReport: async () => shellReport, foregroundDeaths: () => [], report: shellReport }))
const store: Record<string, string> = {}
const globals = { window: globalThis.window, localStorage: globalThis.localStorage }
Object.assign(globalThis, { window: { webkit: { messageHandlers: { files: {}, webauthn: {} } } }, localStorage: store })
afterAll(() => Object.assign(globalThis, globals)) // one process for every file: seek.js reads `window` at import and expects a real one, or none
// Dynamic on purpose: the mocks above must be registered before the modules resolve their imports.
const { report, reportsPage, Reports } = await import("./reports")
const { check } = await import("../apps/reporter.js")

// The Reports DO over a real SQLite, the one Cloudflare gives it; the page's fetch lands on the worker's route.
const db = new Database(":memory:")
const sql = {
  exec(q: string, ...binds: never[]) {
    const rows = /^\s*select/i.test(q) ? db.query(q).all(...binds) : []
    const rowsWritten = rows.length ? 0 : db.query(q).run(...binds).changes
    return { rowsWritten, one: () => rows[0], toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }
  },
}
const env = { APEX: "past.app", REPORTS: { idFromName: () => "all", get: () => reports } } as never
const reports = new Reports({ storage: { sql } } as never, env)
const toWorker = (async (url: string, init: RequestInit) => report(new Request(new URL(url, "https://past.app/ann/"), init), env, "ann")) as typeof fetch
const page = async (path: string) => (await reportsPage(env, new URL(`https://fleet.past.app${path}`))).text()

test("a crash reaches the fleet without the drive's content, once, grouped with its kind, and not when turned off", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = toWorker
  await check()
  const scrubbed = [
    // the last week only: the 8-day-old line stays in the log, it does not make a report
    `${iso(8 * DAY)} page error old`,
    `${iso(50e3)} page reject TypeError: Load failed https://u7-sub1.box/…`,
    `${iso(40e3)} page error Importing binding name 'shares' is not found @seek.js:552`,
    `${iso(30e3)} page queue flush: PUT … refused, folder "…", can't write <file>, token …, from <email>`,
    `${iso(20e3)} page error x is undefined load@https://past.app/seek.js:552:10 at dav (https://u7-sub1.box/…)`,
    `${iso(10e3)} webcontent gone footprint=1880MB available=320MB`,
  ]
  expect(JSON.parse(await page("/reports/1"))).toEqual({
    v: "abc1234", shell: "ios", ua: navigator.userAgent, title: "page reject TypeError: Load failed https://u7-sub1.box/…",
    cpu: shellReport.cpu, ram: shellReport.ram, thermal: "nominal", lowPower: false, metrics: null, crashes: [], log: scrubbed,
  })
  await check() // nothing since: nothing sent
  shellReport.log.push(`${new Date(Date.now() + 1000).toISOString()} page /ann reject TypeError: Load failed https://u7-sub1.box/ann/o/x.jpg`)
  await check()
  apps.reporter!.act("reports-off")
  shellReport.log.push(`${new Date(Date.now() + 2000).toISOString()} page /ann error y is undefined`)
  await check()
  globalThis.fetch = realFetch
  const groups = [...(await page("/reports")).matchAll(/<tr><td>(\d+)<\/td><td>[^<]*<\/td><td>([^<]*)<\/td><td>(\w+)<\/td>/g)].map((m) => m.slice(1))
  expect(groups).toEqual([["2", "page reject TypeError: Load failed https://u7-sub1.box/…", "ann"]])
})
