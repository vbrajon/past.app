// The app in a real browser against `past serve`. First the whole first journey: the lock screen, the first passkey
// (a CDP virtual authenticator with PRF), the paper code, an upload, a reload that opens on the passkey alone, then a
// second device that has no passkey — the code opens it, the drive offers a passkey, and the file reads back there.
// Then the explorer's contract with the apps: what an upload and a preview are with every app in, and with none
// (a device whose apps/ never load: the core alone). What `/welcome` adds on past.app (Stripe, the handle, the claim
// link) is signup.test.ts; from the claim on, hosted and self-host share this path. Needs a Chromium in /Applications
// (or CHROME=<binary>); skipped otherwise.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APPS = ["Brave Browser", "Google Chrome", "Chromium", "Microsoft Edge"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
const CHROME = process.env.CHROME || APPS.find((p) => existsSync(p))
const tmp: string[] = []
const dir = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d }
const procs: { kill(): void }[] = []
afterAll(() => { for (const p of procs) try { p.kill() } catch {} for (const d of tmp) rmSync(d, { recursive: true, force: true }) })

// Ports the OS hands out and the process names: `past serve` with PORT=0 prints the one it bound, Chromium with
// --remote-debugging-port=0 its DevTools socket. A port probed then freed for the process raced every other one on
// the machine (a suite beside this one, a connection's local port): the server lost it and never came up.
// `said` is the first line matching `re`; the pipe keeps draining after it, since a full one stalls the child.
function said(stream: ReadableStream<Uint8Array>, re: RegExp, what: string) {
  const hit = Promise.withResolvers<RegExpMatchArray>()
  void (async () => {
    let text = "", found = false
    for await (const chunk of stream) {
      if (found) continue
      text += new TextDecoder().decode(chunk)
      const m = text.match(re)
      if (m) { found = true; hit.resolve(m) }
    }
    hit.reject(new Error(`${what} ended before saying ${re}: ${text.slice(-500)}`))
  })()
  return hit.promise
}
const health = (port: number) => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())
async function serve() {
  const p = Bun.spawn([...(process.env.RUNTIME === "node" ? ["node", join(import.meta.dir, "cli/past.js")] : [process.execPath, join(import.meta.dir, "cli/past.ts")]), "serve"], { cwd: import.meta.dir, env: { ...process.env, STORE: "fs", DRIVE_ROOT: dir("past-app-drive-"), PORT: "0", TLS_CERT: "", TLS_KEY: "" }, stdout: "pipe", stderr: "ignore" }) // RUNTIME=node: the built bin, after `bun run prepack`
  procs.push(p)
  const port = Number((await said(p.stdout, /listening on :(\d+)/, "past serve"))[1])
  expect(await health(port)).toEqual({ ok: true, creds: 0, recovery: false, store: "fs" })
  return port
}

// CDP over Bun's WebSocket: one connection, flat sessions. Dialogs are accepted as they open and handed to whoever waits.
type Dialog = { type: string; message: string }
type Msg = { id?: number; method?: string; params?: Dialog & { requestId?: string }; sessionId?: string; result?: unknown; error?: unknown }
async function browser() {
  const chrome = Bun.spawn([CHROME!, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir("past-app-browser-")}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1200,800", "about:blank"], { stdout: "ignore", stderr: "pipe" }) // wide: columns and the preview pane, not the phone overlay
  procs.push(chrome)
  const ws = new WebSocket((await said(chrome.stderr, /DevTools listening on (ws:\S+)/, CHROME!))[1])
  const opened = Promise.withResolvers<void>()
  ws.onopen = () => opened.resolve()
  await opened.promise
  let seq = 0
  const waits = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>()
  const dialogs = new Map<string, { resolve: (d: Dialog) => void }[]>()
  const send = <T = Record<string, never>>(method: string, params = {}, sessionId?: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    waits.set(++seq, { res: resolve as (v: unknown) => void, rej: reject })
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }))
    return promise
  }
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data)) as Msg
    if (d.id) { const w = waits.get(d.id)!; waits.delete(d.id); d.error ? w.rej(new Error(JSON.stringify(d.error))) : w.res(d.result); return }
    if (d.method === "Page.javascriptDialogOpening") {
      dialogs.get(d.sessionId!)?.shift()?.resolve({ type: d.params!.type, message: d.params!.message })
      void send("Page.handleJavaScriptDialog", { accept: true }, d.sessionId)
    }
    if (d.method === "Fetch.requestPaused") void send("Fetch.failRequest", { requestId: d.params!.requestId, errorReason: "BlockedByClient" }, d.sessionId) // a device without apps: apps/ never loads
  }
  // A tab in its own profile with its own (empty) authenticator: a device. Without `apps`, nothing under apps/ loads
  // and the service worker is bypassed (it would serve the last load's modules): the core alone, as if the folder were gone.
  async function device(port: number, apps = true) {
    const { browserContextId } = await send<{ browserContextId: string }>("Target.createBrowserContext")
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    for (const m of ["Page.enable", "Runtime.enable", "WebAuthn.enable", "Network.enable"]) await send(m, {}, sessionId)
    await send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true } }, sessionId)
    if (!apps) { await send("Network.setBypassServiceWorker", { bypass: true }, sessionId); await send("Fetch.enable", { patterns: [{ urlPattern: "*/apps/*" }] }, sessionId) }
    const ev = async <T>(expression: string): Promise<T> => { const r = await send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluation failed"); return r.result.value }
    // The page repaints on its own events; the expression names the state waited for, the timeout names the miss.
    const until = async (expression: string) => { for (const t0 = Date.now(); Date.now() - t0 < 15_000;) { if (await ev<boolean>(expression)) return true; await Bun.sleep(100) } return false }
    return {
      ev, until,
      dialog: () => { const w = Promise.withResolvers<Dialog>(); dialogs.set(sessionId, [...(dialogs.get(sessionId) ?? []), w]); return w.promise },
      open: (path = "/") => send("Page.navigate", { url: `http://localhost:${port}${path}` }, sessionId).then(() => until("!!document.querySelector('.lock, .q-row, .photos')")),
      reload: () => send("Page.reload", {}, sessionId),
      cdp: <T = Record<string, never>>(method: string, params = {}) => send<T>(method, params, sessionId), // the tab's own protocol: an emulated phone, a blocked CDN, a screenshot
      size: (width: number, height: number) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 768 }, sessionId),
      // Runs in every document this tab opens, before the page's own scripts: what a paint showed on the way.
      onNewDocument: (source: string) => send("Page.addScriptToEvaluateOnNewDocument", { source }, sessionId),
      click: (act: string) => ev(`document.querySelector('[data-act=${act}]').click(); 1`),
      lock: () => ev<string | null>("document.querySelector('.lock')?.innerText ?? null"),
      lists: (name: string) => until(`!!document.querySelector('.q-row[data-name=${JSON.stringify(name)}]')`),
      async pick(file: string) {
        const doc = await send<{ root: { nodeId: number } }>("DOM.getDocument", {}, sessionId)
        const { nodeId } = await send<{ nodeId: number }>("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#pick" }, sessionId)
        await send("DOM.setFileInputFiles", { files: [file], nodeId }, sessionId)
      },
      // The next passkey assertion's outcome: the error name, or "ok".
      assertion: () => ev(`window.__assert = new Promise((r) => { const get = navigator.credentials.get.bind(navigator.credentials)
        navigator.credentials.get = (o) => get(o).then((c) => { r("ok"); return c }, (e) => { r(e.name); throw e }) }); 1`),
      asserted: () => ev<string>("window.__assert"),
      // The file's bytes, decrypted by this device: the master key made it here.
      read: (name: string) => ev<string>(`(async () => { const { owned } = await import("/app.js"), { drive } = await import("/drive.js")
        const e = Object.values(owned).find((e) => e.path.endsWith(${JSON.stringify("/" + name)}))
        return new TextDecoder().decode(await drive.get("/o/" + e.o)) })()`),
    }
  }
  return { device }
}

// One Chromium for the file, up beside the first server: every test opens its own devices (contexts) in it.
const chromium = CHROME ? browser() : null
const devices = () => chromium!
// A fresh drive's first device: Unlock creates the passkey, the paper code shows once, the drive is open.
async function firstDevice(port: number, apps = true) {
  const d = await (await devices()).device(port, apps)
  await d.open()
  const paper = d.dialog()
  await d.click("unlock")
  await paper
  await d.until("!document.querySelector('.lock')")
  return d
}
// A JPEG the page draws itself: a real picture for createImageBitmap, no fixture on disk.
async function picture(d: { ev: <T>(e: string) => Promise<T> }, name: string) {
  const b64 = await d.ev<string>("(() => { const c = document.createElement('canvas'); c.width = 640; c.height = 480; const x = c.getContext('2d'); x.fillStyle = '#4285f4'; x.fillRect(0, 0, 640, 480); return c.toDataURL('image/jpeg').split(',')[1] })()")
  const file = join(dir("past-app-file-"), name)
  writeFileSync(file, Buffer.from(b64, "base64"))
  return file
}
const record = (name: string) => `import("/app.js").then((m) => { const e = Object.values(m.owned).find((e) => e.path.endsWith(${JSON.stringify("/" + name)})); return e && { path: e.path, ph: !!e.ph, tk: !!e.tk, shot: e.shot } })`

test.skipIf(!CHROME)("first device: passkey, paper code, upload, reload; second device: code, passkey offered, file readable", async () => {
  const port = await serve()
  const { device } = await devices()

  // A fresh drive: the lock screen, Unlock creates the passkey, the paper code is shown once.
  const a = await device(port)
  await a.open()
  expect(await a.lock()).toBe(`Past\nlocalhost:${port}\nUnlock\nRecovery code`)
  const paper = a.dialog()
  await a.click("unlock")
  const code = (await paper).message.match(/[0-9a-f]{4}(?:-[0-9a-f]{4}){7}/)?.[0]
  expect(await paper).toEqual({ type: "alert", message: expect.stringContaining(`Keep it somewhere safe:\n\n${code}`) })
  expect([await a.lock(), await health(port)]).toEqual([null, { ok: true, creds: 1, recovery: true, store: "fs" }])

  // An upload lands as a row; a reload opens on the passkey alone, no button — not even for a frame on the way.
  const file = join(dir("past-onboarding-file-"), "hello.txt")
  writeFileSync(file, "hello from device A")
  await a.pick(file)
  expect(await a.lists("hello.txt")).toBe(true)
  await a.onNewDocument("new MutationObserver(() => { if (document.querySelector('[data-act=unlock], [data-act=code]')) window.__lockPainted = true }).observe(document, { childList: true, subtree: true })")
  await a.reload()
  expect([await a.lists("hello.txt"), await a.lock(), await a.ev("window.__lockPainted ?? false")]).toEqual([true, null, false])

  // A second device holds no passkey: Unlock fails in the authenticator and the lock screen stays as it was; the code
  // opens the drive, the drive offers a passkey, and the bytes read back here.
  const b = await device(port)
  await b.open()
  await b.assertion()
  await b.click("unlock")
  expect([await b.asserted(), await b.lock()]).toEqual(["NotAllowedError", `Past\nlocalhost:${port}\nUnlock\nRecovery code`])
  await b.click("code")
  await b.until("!!document.querySelector('input.field')")
  await b.ev(`document.querySelector('input.field').value = ${JSON.stringify(code)}; 1`)
  const offer = b.dialog()
  await b.click("recover")
  expect([await b.lists("hello.txt"), await offer]).toEqual([true, { type: "confirm", message: "Add a passkey on this device?" }])
  expect(await b.read("hello.txt")).toBe("hello from device A")
  await b.until("import('/app.js').then((m) => m.state.creds === 2)")
  expect(await health(port)).toEqual({ ok: true, creds: 2, recovery: true, store: "fs" })

  // Two devices of one model (both this Chromium: "MacIntel") tell apart without agreeing on anything: each row is
  // keyed by its own id, the shown name takes the id's head only when another row reads the same. The upload names
  // A as its writer; B's row carries the passkey it just enrolled (journaled after the enrol: wait for it, not creds).
  await b.until("Promise.all([import('/app.js'), import('/drive.js')]).then(([m, d]) => !!m.devices[d.drive.deviceId()]?.cred)")
  const reg = await b.ev<{ names: string[]; byA: boolean; cred: boolean }>(`(async () => {
    const m = await import('/app.js'); const { drive } = await import('/drive.js')
    const me = drive.deviceId(); const other = Object.keys(m.devices).find((i) => i !== me)
    const file = Object.values(m.owned).find((e) => e.path.endsWith('/hello.txt'))
    return { names: [other, me].map(m.deviceName), byA: file.by === other, cred: m.devices[me].cred === drive.credId() }
  })()`)
  expect(reg).toEqual({ names: [expect.stringMatching(/^MacIntel [0-9a-f]{4}$/), expect.stringMatching(/^MacIntel [0-9a-f]{4}$/)], byA: true, cred: true })
  expect(reg.names[0]).not.toBe(reg.names[1])
  // Access › Devices: one list, devices by last write (A wrote, B did not), each with the passkey it holds — A's
  // revocable from B, B's own not — then the ways in. The paper code hangs off the Recovery code row, not the list.
  await b.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'settings', path: '/access' }))")
  await b.until("[...document.querySelectorAll('.settings .section')[1]?.querySelectorAll('.row .meta') ?? []].filter((m) => /passkey/.test(m.textContent)).length === 2")
  const rows = await b.ev<string[][]>("[...document.querySelectorAll('.settings .section')].map((s) => [s.querySelector('h2'), ...s.querySelectorAll('.row .name')].map((n) => n.textContent))")
  expect(rows).toEqual([["Shares"], ["Devices", ...reg.names, "Add this device", "Add a computer", "Recovery code"]])
  expect(await b.ev<string[]>("[...document.querySelectorAll('.settings .section')[1].querySelectorAll('.row .meta')].slice(0, 2).map((n) => n.textContent)")).toEqual([expect.stringMatching(/^1 files · .* · passkey MacIntel$/), "this device · 0 files · passkey MacIntel"])
  expect(await b.ev<string[][]>("[...document.querySelectorAll('.settings .section')[1].querySelectorAll('.row')].slice(0, 2).map((r) => [...r.querySelectorAll('button')].map((b) => b.textContent))")).toEqual([["Rename", "Revoke"], ["Rename"]])
  // Revoking A's passkey from B drops A's row with it: B stands alone, its name without the id's head.
  await b.ev("document.querySelector('[data-act=cred-revoke]').click(); 1")
  expect(await b.until("import('/app.js').then((m) => Object.keys(m.devices).length === 1)")).toBe(true)
  expect(await b.ev<string[]>("[...document.querySelectorAll('.settings .section')[1].querySelectorAll('.row .name')].map((n) => n.textContent)")).toEqual(["MacIntel", "Add this device", "Add a computer", "Recovery code"])
}, 90_000)

// A device with nothing left to revoke (opened by the recovery code, its passkey revoked), or a stale twin of this
// browser holding this very passkey (its id lost with a cleared profile): Forget drops its row, and a reload keeps
// it gone. A logout keeps this device's id: the next open updates its row rather than adding a twin.
test.skipIf(!CHROME)("devices: Forget drops a row with no credential of its own for good; a logout keeps this device's id", async () => {
  const a = await firstDevice(await serve())
  const reg = "import('/app.js').then((m) => Object.fromEntries(Object.entries(m.devices).map(([k, d]) => [k, d.name ?? d.model])))"
  const me = await a.ev<string>("import('/drive.js').then(({ drive }) => drive.deviceId())")
  await a.ev("import('/app.js').then(async (m) => { const { drive } = await import('/drive.js'); await drive.journal({ op: 'meta', d: { zz11: { model: 'MacIntel' }, zz22: { model: 'MacIntel', name: 'Old laptop' }, zz33: { model: 'MacIntel', cred: drive.credId() } } }); await m.refreshDrive(); m.dispatch({ type: 'go', app: 'settings', path: '/access' }); return 1 })")
  expect(await a.until("document.querySelectorAll('[data-act=device-forget]').length === 3")).toBe(true)
  expect(await a.ev<string[][]>("[...document.querySelectorAll('.settings .row')].filter((r) => r.querySelector('[data-act=device-rename]')).map((r) => [r.querySelector('.name').textContent, ...[...r.querySelectorAll('button')].map((b) => b.textContent)])")).toEqual([["MacIntel " + me.slice(0, 4), "Rename"], ["MacIntel zz11", "Rename", "Forget"], ["Old laptop", "Rename", "Forget"], ["MacIntel zz33", "Rename", "Forget"]])
  for (const id of ["zz11", "zz33"]) {
    await a.ev(`document.querySelector('[data-act=device-forget][data-id=${id}]').click(); 1`)
    expect(await a.until(`${reg}.then((d) => !d.${id})`)).toBe(true)
  }
  await a.reload()
  expect(await a.until("!document.querySelector('.lock') && !!document.querySelector('.settings .row')")).toBe(true)
  expect(await a.ev(reg)).toEqual({ [me]: "MacIntel", zz22: "Old laptop" })
  await a.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'settings', path: '/drive' }))")
  await a.click("logout")
  expect(await a.until("!!document.querySelector('[data-act=unlock]')")).toBe(true)
  await a.click("unlock")
  expect(await a.until(`!document.querySelector('.lock') && ${reg}.then((d) => Object.keys(d).length === 2)`)).toBe(true)
  expect(await a.ev(`import('/drive.js').then(({ drive }) => drive.deviceId()).then((id) => ${reg}.then((d) => [id, d]))`)).toEqual([me, { [me]: "MacIntel", zz22: "Old laptop" }])
}, 90_000)

// Activity: the journal's days from their keys, a day opening into bursts — puts two minutes apart from one device are
// one line, a move half an hour on is its own, another device's put cuts — and a file added, deleted and purged, spelled
// out by name (the purge record keeps it once the trash forgot). Time travel to between the add and the delete shows
// the purged file beside a live one: Gone, and Restore.
test.skipIf(!CHROME)("history: days from keys, bursts on open, a purge is named and its file cannot be restored", async () => {
  const a = await firstDevice(await serve())
  // Yesterday, at chosen minutes (a key is its ms): Activity reads j/ itself. Today, for real: c.jpg from another
  // device, b.jpg from this one; `mid` is b.jpg's own moment, before it goes.
  const mid = await a.ev<number>(`(async () => { const { drive } = await import('/drive.js'), m = await import('/app.js')
    const day = new Date().setHours(0, 0, 0, 0) - 864e5, at = (h, mn) => day + h * 36e5 + mn * 6e4, by = drive.deviceId()
    const put = (t, rec) => drive.put('/j/' + t + '-' + ('00000' + (t % 0xffffff).toString(16)).slice(-6), new TextEncoder().encode(JSON.stringify(rec)))
    for (let i = 1; i <= 12; i++) await put(at(14, 2 * i), { op: 'put', id: 'p' + i, o: 'p' + i, path: '/Trip/a-' + i + '.jpg', size: i, mtime: day, by })
    await put(at(16, 30), { op: 'mv', from: '/Trip/a-3.jpg', to: '/Trip/old' })
    await drive.journal({ op: 'put', id: 'c', o: 'c', path: '/Trip/c.jpg', size: 1, mtime: day, by: 'zz' })
    const kb = await drive.journal({ op: 'put', id: 'b', o: 'b', path: '/Trip/b.jpg', size: 1, mtime: day, by })
    await m.refreshDrive()
    m.dispatch({ type: 'go', app: 'files', path: '/Trip' })
    return Number(kb.split('-')[0]) })()`)
  const preview = async (name: string, id: string) => {
    await a.lists(name)
    await a.ev(`document.querySelector('.q-row[data-name=${JSON.stringify(name)}]').click(); 1`)
    expect(await a.until(`document.querySelector('.pv')?.dataset.id === '${id}'`)).toBe(true)
    return a.ev<[string, boolean, string][]>("[...document.querySelector('.pv .acts').querySelectorAll('button')].map((b) => [b.textContent, b.disabled, b.dataset.act ?? ''])")
  }
  await preview("b.jpg", "b")
  await a.click("rm")
  expect(await a.until("import('/app.js').then((m) => !!m.trash.b)")).toBe(true)
  await a.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'files', path: '/Trash/Trip' }))")
  await preview("b.jpg", "b")
  await a.click("purge") // the confirm is accepted (browser)
  expect(await a.until("import('/app.js').then((m) => !m.trash.b)")).toBe(true)
  await a.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'settings', path: '/' }))")
  await a.click("page-history")
  const rows = (sel: string) => a.ev<string[][]>(`[...[...document.querySelectorAll('.settings .section')].find((s) => s.querySelector('h2').textContent === 'Activity').querySelectorAll('${sel}')].map((r) => [r.querySelector('.name').textContent, r.querySelector('.meta').textContent, ...[...r.querySelectorAll('button')].map((b) => b.textContent)])`)
  expect(await a.until("document.querySelectorAll('.settings [data-act=day]').length === 2")).toBe(true)
  const time = "\\d{1,2}:\\d\\d(?:\\s[AP]M)?" // en-US puts U+202F before AM/PM
  expect(await rows(".row.pick")).toEqual([["Today", expect.stringMatching(new RegExp(`^\\d+ changes · ${time}(–${time})?$`)), "Before", "Open"], ["Yesterday", expect.stringMatching(new RegExp(`^13 changes · ${time}–${time}$`)), "Before", "Open"]])
  for (const day of [0, 1]) await a.ev(`document.querySelectorAll('.settings [data-act=day]')[${day}].click(); 1`) // each open repaints: the next button is a new one
  expect(await a.until("document.querySelectorAll('.settings .row.sub').length === 4")).toBe(true)
  expect(await rows(".row.pick, .row.sub")).toEqual([
    ["Today", expect.stringMatching(new RegExp(`^Added 2 · Deleted 1 · Deleted permanently 1 · ${time}(–${time})?$`)), "Before", "Close"],
    ["Added b.jpg · Deleted b.jpg · Deleted permanently b.jpg", expect.stringMatching(new RegExp(`^${time}(–${time})? · MacIntel$`)), "Before"],
    ["Added c.jpg", expect.stringMatching(new RegExp(`^${time} · zz$`)), "Before"],
    ["Yesterday", expect.stringMatching(new RegExp(`^Added 12 · Moved 1 · ${time}–${time}$`)), "Before", "Close"],
    ["Moved a-3.jpg → /Trip/old", expect.stringMatching(new RegExp(`^${time}$`)), "Before"],
    ["Added a-1.jpg and 11 more", expect.stringMatching(new RegExp(`^${time}–${time} · MacIntel$`)), "Before"],
  ])
  // Between the add and the delete: b.jpg is there, its bytes are not — c.jpg's are.
  await a.ev(`(() => { const b = document.querySelector('.settings [data-act=view-at]'); b.dataset.at = '${mid}'; b.click(); return 1 })()`)
  expect(await a.until("import('/app.js').then((m) => !!m.state.past && m.state.app === 'files')")).toBe(true)
  await a.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'files', path: '/Trip' }))")
  expect(await preview("b.jpg", "b")).toEqual([["Gone", true, ""], ["", false, "download"]])
  expect(await preview("c.jpg", "c")).toEqual([["Restore", false, "restore-past"], ["", false, "download"]])
}, 90_000)

// Empty trash, in Settings › History › Debug, takes the history with it: the trash and every past state go, nothing
// before now to travel to. A second device that opened before it boots on its cache: the fold's mark in the records
// past that cache sends it to the index, so it sees the trash empty rather than replaying what it never saw.
test.skipIf(!CHROME)("history: Empty trash purges and resets the history; a device cached before it reads the index", async () => {
  const port = await serve()
  const { device } = await devices()
  const a = await device(port)
  await a.open()
  const paper = a.dialog()
  await a.click("unlock")
  const code = (await paper).message.match(/[0-9a-f]{4}(?:-[0-9a-f]{4}){7}/)![0]
  await a.until("!document.querySelector('.lock')")
  const t0 = Date.now()
  const file = join(dir("past-history-file-"), "gone.txt")
  writeFileSync(file, "soon gone")
  await a.pick(file)
  expect(await a.lists("gone.txt")).toBe(true)
  await a.ev("import('/app.js').then(async (m) => { const { drive } = await import('/drive.js'); const id = Object.keys(m.owned).find((k) => m.owned[k].path === '/gone.txt'); await drive.journal({ op: 'rm', id }); await m.refreshDrive(); return 1 })")
  expect(await a.until("import('/app.js').then((m) => Object.keys(m.trash).length === 1)")).toBe(true)

  const b = await device(port)
  await b.open()
  await b.click("code")
  await b.until("!!document.querySelector('input.field')")
  await b.ev(`document.querySelector('input.field').value = ${JSON.stringify(code)}; 1`)
  const offer = b.dialog()
  await b.click("recover")
  await offer
  expect(await b.until("import('/app.js').then((m) => Object.keys(m.trash).length === 1)")).toBe(true) // B's cache holds the trashed file

  await a.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'settings', path: '/history' }))")
  expect(await a.until("!!document.querySelector('.settings [data-act=empty-trash]')")).toBe(true)
  await a.click("empty-trash") // the confirm is accepted as it opens
  expect(await a.until("import('/app.js').then((m) => !Object.keys(m.trash).length)")).toBe(true)
  expect(await a.ev(`import('/drive.js').then(async ({ drive }) => [(await drive.ls('/x')).length, await drive.stateAt(${t0}).then(() => 'a past', (e) => e.message)])`)).toEqual([1, "no history that far back"])
  expect(await a.until("!document.querySelector('.settings [data-act=empty-trash]')")).toBe(true) // nothing left to empty

  // B boots on its cache, behind the fold: the index, not a replay of what it never saw.
  await b.reload()
  expect(await b.until("!document.querySelector('.lock') && import('/app.js').then((m) => m.catchup.paintAt && Object.keys(m.trash).length === 0)")).toBe(true)
  expect(await b.ev("import('/app.js').then((m) => [m.catchup.cached, Object.keys(m.trash), Object.values(m.owned).map((e) => e.path)])")).toEqual([true, [], []])

  // B open while A empties again: its next tick meets the fold's mark and takes the store's state whole.
  await a.ev("import('/app.js').then(async (m) => { const { drive } = await import('/drive.js'); await drive.journal({ op: 'put', id: 'g2', o: 'g2', path: '/gone2.txt', size: 1, mtime: 1 }); await drive.journal({ op: 'rm', id: 'g2' }); await m.refreshDrive(); return 1 })")
  await b.ev("import('/app.js').then((m) => m.refreshDrive())")
  expect(await b.ev("import('/app.js').then((m) => Object.keys(m.trash))")).toEqual(["g2"])
  expect(await a.until("!!document.querySelector('.settings [data-act=empty-trash]')")).toBe(true)
  await a.click("empty-trash")
  expect(await a.until("import('/app.js').then((m) => !Object.keys(m.trash).length)")).toBe(true)
  await b.ev("import('/app.js').then((m) => m.refreshDrive())")
  expect(await b.ev("import('/app.js').then((m) => [Object.keys(m.trash), m.catchup.cached])")).toEqual([[], true]) // no reload: the same page
}, 90_000)

// Debug's log opens as one block that scrolls inside; History repaints on its own (the report read again, Activity
// landing), and a repaint leaves the block where the finger left it.
test.skipIf(!CHROME)("debug: the open log keeps its scroll across a repaint", async () => {
  const a = await firstDevice(await serve())
  await a.size(390, 844)
  await a.ev("localStorage.diagLog = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ at: Date.now() - (40 - i) * 60e3, msg: 'line ' + i }))); 1")
  await a.ev("import('/app.js').then((m) => { m.dispatch({ type: 'go', app: 'settings', path: '/history' }); return 1 })")
  expect(await a.until("!!document.querySelector('[data-act=log-open]') && !/Reading…/.test(document.querySelector('.settings').innerText)")).toBe(true)
  await a.click("log-open")
  expect(await a.until("!!document.querySelector('.settings pre.diag')")).toBe(true)
  expect(await a.ev("(() => { const p = document.querySelector('.settings pre.diag'); p.scrollTop = 150; return p.scrollTop })()")).toBe(150)
  await a.ev("import('/app.js').then((m) => { m.painted.app = ''; m.render(); return 1 })")
  expect(await a.ev("document.querySelector('.settings pre.diag').scrollTop")).toBe(150)
}, 60_000)

// With every app in: a picture uploaded from Files lands in the gallery by year, its blur and thumb journaled beside
// it (photos' `landing`, media's `sidecar`); the gallery folder opens Photos (`claims`); Files previews it from the
// thumb over its blur (`preview`).
test.skipIf(!CHROME)("apps: a picture lands in the gallery with its thumb, the gallery opens Photos, Files previews the thumb", async () => {
  const a = await firstDevice(await serve())
  await a.pick(await picture(a, "smoke.jpg"))
  expect(await a.until(`${record("smoke.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  expect(await a.ev(record("smoke.jpg"))).toEqual({ path: expect.stringMatching(/^\/photos\/\d{4}\/smoke\.jpg$/), ph: true, tk: true, shot: "received" }) // a canvas writes no camera
  await a.ev("document.querySelector('.q-row[data-path=\"/photos\"]').click(); 1")
  expect(await a.until("import('/app.js').then((m) => m.state.app === 'photos' && !!document.querySelector('.th[data-act=photo]'))")).toBe(true)
  await a.ev(`import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'files', path: '/photos/${new Date().getFullYear()}' }))`)
  await a.ev("document.querySelector('.q-row[data-name=\"smoke.jpg\"]').click(); 1")
  expect(await a.until("!!document.querySelector('.pv-pane img[data-fid].on')")).toBe(true)
  expect(await a.ev("[!!document.querySelector('.pv-pane img.blur'), document.querySelector('.pv-pane img[data-fid]').naturalWidth]")).toEqual([true, 384])
}, 60_000)

// The player is the platform's <video>, fed by the service worker range by range (sw.js `stream`, media.js
// `streamTo`): a film the page records itself (MediaRecorder, MP4) goes up sealed, Files previews it from
// `stream/<token>`, it plays, and a seek near the end reads where it lands — with no whole file in the page. A hard
// reload leaves the page to the network: the film asks the worker to claim it, and streams. A browser without
// workers plays the same film whole, decrypted into a Blob.
test.skipIf(!CHROME)("video: a film plays from the service worker's stream and seeks, after a hard reload too; whole without a worker", async () => {
  const a = await firstDevice(await serve())
  expect(await a.until("!!navigator.serviceWorker.controller")).toBe(true)
  const b64 = await a.ev<string>(`(async () => {
    const c = document.createElement("canvas"); c.width = 320; c.height = 240; const x = c.getContext("2d")
    const rec = new MediaRecorder(c.captureStream(30), { mimeType: "video/mp4" }), parts = []
    rec.ondataavailable = (e) => parts.push(e.data)
    const done = new Promise((ok) => { rec.onstop = ok })
    rec.start(250)
    for (let i = 0; i < 90; i++) { x.fillStyle = "hsl(" + i * 4 + ", 80%, 50%)"; x.fillRect(0, 0, 320, 240); await new Promise((r) => requestAnimationFrame(r)) }
    rec.stop(); await done
    const buf = new Uint8Array(await new Blob(parts).arrayBuffer()); let s = ""; for (const b of buf) s += String.fromCharCode(b); return btoa(s) })()`)
  const file = join(dir("past-app-film-"), "film.mp4")
  writeFileSync(file, Buffer.from(b64, "base64"))
  await a.pick(file)
  expect(await a.until(`${record("film.mp4")}.then((e) => !!e)`)).toBe(true)
  const where = await a.ev<string>(`${record("film.mp4")}.then((e) => e.path.slice(0, e.path.lastIndexOf("/")) || "/")`)
  await a.ev(`import('/app.js').then((m) => { m.dispatch({ type: 'go', app: 'files', path: ${JSON.stringify(where)} }); return 1 })`)
  await a.lists("film.mp4")
  await a.ev("document.querySelector('.q-row[data-name=\"film.mp4\"]').click(); 1")
  expect(await a.until("!!document.querySelector('video.pv-player')?.src.includes('/stream/')")).toBe(true)
  await a.ev("(() => { const v = document.querySelector('video.pv-player'); v.muted = true; v.play(); return 1 })()")
  expect(await a.until("(() => { const v = document.querySelector('video.pv-player'); return v.readyState >= 2 && v.currentTime > 0.3 })()")).toBe(true)
  await a.ev("(() => { const v = document.querySelector('video.pv-player'); v.currentTime = v.duration - 0.5; return 1 })()")
  expect(await a.until("(() => { const v = document.querySelector('video.pv-player'); return !v.seeking && v.currentTime >= v.duration - 0.6 && !v.error })()")).toBe(true)
  // A hard reload: the browser bypasses the worker for the page, the film has it claim the page, and streams.
  await a.cdp("Page.reload", { ignoreCache: true })
  expect(await a.until("!document.querySelector('.lock') && !navigator.serviceWorker.controller")).toBe(true)
  await a.lists("film.mp4")
  await a.ev("document.querySelector('.q-row[data-name=\"film.mp4\"]').click(); 1")
  expect(await a.until("!!document.querySelector('video.pv-player')?.src.includes('/stream/')")).toBe(true)
  await a.ev("(() => { const v = document.querySelector('video.pv-player'); v.muted = true; v.play(); return 1 })()")
  expect(await a.until("(() => { const v = document.querySelector('video.pv-player'); return v.readyState >= 2 && v.currentTime > 0.3 && !v.error })()")).toBe(true)
  // A browser without workers: the same film plays whole, from a Blob.
  await a.onNewDocument("Object.defineProperty(Navigator.prototype, 'serviceWorker', { get: () => undefined })")
  await a.open(where)
  expect(await a.until("!document.querySelector('.lock')")).toBe(true)
  await a.lists("film.mp4")
  await a.ev("document.querySelector('.q-row[data-name=\"film.mp4\"]').click(); 1")
  expect(await a.until("document.querySelector('video.pv-player')?.src.startsWith('blob:')")).toBe(true)
  await a.ev("(() => { const v = document.querySelector('video.pv-player'); v.muted = true; v.play(); return 1 })()")
  expect(await a.until("(() => { const v = document.querySelector('video.pv-player'); return v.readyState >= 2 && v.currentTime > 0.3 && !v.error })()")).toBe(true)
}, 90_000)

// The shell is one snapshot of one deploy (sw.js). A deploy that adds a module names it in the page, which goes
// network-first: before the fix that file came from the network over the snapshot's old modules (reporter.js importing
// an export the old settings.js lacked). Now a page naming a file the snapshot lacks takes the new snapshot first.
// And a page booted by ?code= (the demo, a deck), whose URL lost the code at unlock, reloads on a stale snapshot
// with its code put back — on the lock screen otherwise.
test.skipIf(!CHROME)("shell: a page naming a file the snapshot lacks lands the whole new deploy; a ?code= page on a stale snapshot reloads unlocked", async () => {
  const port = await serve()
  const { device } = await devices()
  const a = await device(port)
  await a.open()
  const paper = a.dialog()
  await a.click("unlock")
  const code = (await paper).message.match(/[0-9a-f]{4}(?:-[0-9a-f]{4}){7}/)![0]
  await a.until("!document.querySelector('.lock')")
  expect(await a.until("!!navigator.serviceWorker.controller")).toBe(true)
  const rows = `(async (fn) => { const d = await new Promise((ok, ko) => { const r = indexedDB.open("app-shell", 1); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error) })
    const tx = d.transaction("files", "readwrite"), s = tx.objectStore("files"), out = await fn(s, (r) => new Promise((ok) => { r.onsuccess = () => ok(r.result) }))
    await new Promise((ok) => { tx.oncomplete = ok }); return out })`
  expect(await a.until(`${rows}(async (s, w) => (await w(s.getAllKeys())).some((k) => k.endsWith("/apps/transfer.js")))`)).toBe(true)
  // The snapshot as an older deploy left it: settings.js an old body, transfer.js — a file the page names — not there at all.
  await a.ev(`${rows}(async (s, w) => { const k = (await w(s.getAllKeys())).find((k) => k.endsWith("/apps/settings.js")); const row = await w(s.get(k)); s.put({ ...row, body: new TextEncoder().encode("export const OLD = 1").buffer }, k); s.delete(k.replace("settings.js", "transfer.js")); return 1 })`)
  await a.open()
  expect(await a.until("!document.querySelector('.lock') && !!navigator.serviceWorker.controller")).toBe(true)
  expect(await a.ev(`${rows}(async (s, w) => { const ks = await w(s.getAllKeys()); const row = await w(s.get(ks.find((k) => k.endsWith("/apps/settings.js")))); return [ks.some((k) => k.endsWith("/apps/transfer.js")), new TextDecoder().decode(row.body).startsWith("export const OLD")] })`)).toEqual([true, false])
  // A device with no passkey, in by the code alone (the demo's frame, on a scene with a query): its snapshot names
  // another deploy, so the launch check reloads the page — on the URL it was opened with, the drive open again on
  // that scene's search.
  const b = await device(port)
  await b.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] }) // the scene's search never downloads the model here
  await b.open(`/?code=${code}`)
  expect(await b.until("!document.querySelector('.lock') && !!navigator.serviceWorker.controller")).toBe(true)
  expect(await b.until(`${rows}(async (s, w) => (await w(s.getAllKeys())).some((k) => k.endsWith("/version.json")))`)).toBe(true)
  await b.ev(`${rows}(async (s, w) => { const k = (await w(s.getAllKeys())).find((k) => k.endsWith("/version.json")); const row = await w(s.get(k)); s.put({ ...row, body: new TextEncoder().encode('{"v":"old","at":"2000-01-01T00:00:00Z"}').buffer }, k); return 1 })`)
  await b.onNewDocument("sessionStorage.docs = (Number(sessionStorage.docs) || 0) + 1") // documents this tab ran since: the reload is the second
  await b.ev("sessionStorage.docs = 0; 1")
  await b.open(`/?code=${code}&scene=photos&q=sunset`)
  expect(await b.until("sessionStorage.docs === '2' && !document.querySelector('.lock') && import('/app.js').then((m) => m.state.session === 'unlocked')")).toBe(true)
  expect(await b.ev("import('/app.js').then((m) => [sessionStorage.docs, location.pathname + location.search, m.state.app, m.state.pq, document.querySelector('.lock')?.innerText ?? null])")).toEqual(["2", "/photos", "photos", "sunset", null])
}, 90_000)

// A star is the picture's, not the name's: the viewer's toggle journals `fav` on every live entry of the object (its
// year and an album, as a Takeout lays them out), the gallery's Favourites filter follows at once, and a reload keeps
// it — unstarred is `false` on both, never dropped.
test.skipIf(!CHROME)("photos: the star journals fav on every entry of the object, the gallery follows, a reload keeps it", async () => {
  const a = await firstDevice(await serve())
  await a.pick(await picture(a, "star.jpg"))
  expect(await a.until(`${record("star.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  await a.ev(`(async () => { const m = await import("/app.js"), { drive } = await import("/drive.js")
    await drive.journal(drive.linkRec(Object.values(m.owned).find((e) => e.path.endsWith("/star.jpg")), "/Albums/Trip/star.jpg"))
    await m.refreshDrive(); return 1 })()`)
  const favs = `import("/app.js").then((m) => Object.values(m.owned).filter((e) => e.path.endsWith("/star.jpg")).map((e) => e.fav))`
  const star = "document.querySelector('.lightbox [data-act=fav]')?.textContent"
  const favourites = "(() => { document.querySelector('[data-act=search]').click(); document.querySelector('.pq').value = 'favorite'; document.querySelector('.pq').dispatchEvent(new Event('input', { bubbles: true })); return 1 })()"
  const hits = "document.querySelectorAll('#seekpane .th[data-act=photo]').length"
  expect(await a.ev(favs)).toEqual([null, null]) // absent (undefined comes back null over CDP)
  await a.ev("document.querySelector('.q-row[data-path=\"/photos\"]').click(); 1")
  expect(await a.until("!!document.querySelector('.photos .th[data-act=photo]')")).toBe(true)
  await a.ev("document.querySelector('.photos .th[data-act=photo]').click(); 1")
  expect(await a.until(`${star} === "☆"`)).toBe(true)
  await a.click("fav")
  expect(await a.until(`${favs}.then((f) => f.every((v) => v === true))`)).toBe(true)
  expect([await a.ev(star), (await a.ev<unknown[]>(favs)).length]).toEqual(["★", 2])
  await a.ev("document.querySelector('.lightbox [data-act=close]').click(); 1")
  await a.ev(favourites)
  expect(await a.until(`${hits} === 1`)).toBe(true)
  // The word typed is the chip's: Favourites lit, and a tap takes the filter out of the field, not beside it.
  expect(await a.until("document.querySelector('#seekpane .chip.on')?.firstChild.textContent.trim() === 'Favourites'")).toBe(true)
  await a.ev("document.querySelector('#seekpane .chip.on').click(); 1")
  expect(await a.ev("document.querySelector('.pq').value")).toBe("")

  await a.reload()
  expect(await a.until(`${favs}.then((f) => f.length === 2 && f.every((v) => v === true) && !!document.querySelector('.photos .th[data-act=photo]'))`)).toBe(true)
  await a.ev("document.querySelector('.photos .th[data-act=photo]').click(); 1")
  expect(await a.until(`${star} === "★"`)).toBe(true)
  await a.click("fav")
  expect(await a.until(`${favs}.then((f) => f.every((v) => v === false))`)).toBe(true)
  await a.reload()
  expect(await a.until(`${favs}.then((f) => f.length === 2 && f.every((v) => v === false))`)).toBe(true)
}, 90_000)

// The rail lies over the grid's right column. On a dark rail (a finger, before scroll or hover) a tap opens the photo
// beneath and a slide of 6 px or more lights the rail and opens nothing. On a lit rail (a mouse over it, or a finger
// during scroll) a press seeks at once and opens nothing. Real input (CDP), not el.click(): pointerenter, pointer
// capture and the click the browser raises at release are the path.
test.skipIf(!CHROME)("photos: a dark rail passes a tap through and seeks on slide; a lit rail seeks on press", async () => {
  const a = await firstDevice(await serve())
  for (const n of ["r1.jpg", "r2.jpg", "r3.jpg"]) { await a.pick(await picture(a, n)); expect(await a.until(`${record(n)}.then((e) => !!e?.tk)`)).toBe(true) }
  await a.size(390, 844)
  await a.ev("document.querySelector('.q-row[data-path=\"/photos\"]').click(); 1")
  expect(await a.until("document.querySelectorAll('.photos .th[data-act=photo]').length === 3")).toBe(true)
  const at = await a.ev<{ x: number; y: number; id: string; key: string; under: string }>(`(() => { const r = document.querySelector('.photos > .rail').getBoundingClientRect()
    const t = [...document.querySelectorAll('.photos .th[data-act=photo]')].sort((p, q) => q.getBoundingClientRect().right - p.getBoundingClientRect().right)[0], b = t.getBoundingClientRect()
    const x = r.left + r.width / 2, y = b.top + b.height / 2
    return { x, y, id: t.dataset.id, key: t.dataset.key, under: document.elementFromPoint(x, y).className } })()`)
  expect(at.under).toBe("rail")
  const opened = "document.querySelector('.lightbox')?.dataset.id ?? null"
  const railHas = (cls: string) => a.ev<boolean>(`document.querySelector('.photos > .rail').classList.contains(${JSON.stringify(cls)})`)
  const close = async () => { await a.ev("document.querySelector('.lightbox [data-act=close]').click(); 1"); expect(await a.until("!document.querySelector('.lightbox')")).toBe(true) }
  // Finger on a dark rail: a tap opens the photo beneath it.
  await a.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
  await a.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] })
  await a.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  expect(await a.until(`${opened} === ${JSON.stringify(at.id)}`)).toBe(true)
  await close()
  // Finger slide on a dark rail lights the rail (.live, and .scrolling for 1 s) and opens nothing.
  await a.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] })
  for (let i = 1; i <= 5; i++) await a.cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x, y: at.y + i * 10 }] })
  expect(await railHas("live")).toBe(true)
  await a.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  expect(await a.ev(opened)).toBe(null)
  // Finger on a lit rail (.scrolling): a tap seeks at once and opens nothing.
  expect(await railHas("scrolling")).toBe(true)
  await a.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] })
  const litTap = await railHas("live")
  await a.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  expect([litTap, await a.ev(opened)]).toEqual([true, null])
  // Once the 1 s window ends, the rail goes dark again; a mouse entering lights it (.hover) and clicks/slides seek, opening nothing.
  expect(await a.until("!document.querySelector('.photos > .rail').matches('.scrolling, .live')")).toBe(true)
  await a.cdp("Emulation.setTouchEmulationEnabled", { enabled: false })
  await a.ev("window.__clicks = []; document.addEventListener('click', (e) => __clicks.push(e.target.closest('.th') ? 'tile' : e.target.classList[0]), true); 1")
  await a.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y })
  expect(await railHas("hover")).toBe(true)
  await a.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 })
  const litOnDown = await railHas("live")
  await a.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", buttons: 0, clickCount: 1 })
  expect([litOnDown, await a.ev("__clicks"), await a.ev(opened)]).toEqual([true, ["rail"], null])
  await a.ev("window.__clicks = []; 1")
  await a.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 })
  await a.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y + 50, button: "left", buttons: 1 })
  const slid = await railHas("live")
  await a.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y + 50, button: "left", buttons: 0, clickCount: 1 })
  expect([slid, await a.ev("__clicks"), await a.ev(opened)]).toEqual([true, ["rail"], null])
  await a.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 })
  expect(await railHas("hover")).toBe(false)
}, 90_000)

// A memory's link, as the shells' widget and notification open it (ios/Shared/MemoriesPlan.swift, android Memories.kt):
// /photos?q=<month> <day> <year> searches the photo's own day, and the query leaves the URL; without the year it is that
// day in every year. Another day, or another year, is none of this one.
// Into a page already open, the shell routes it in place (driveOpen): the same document, the search on its day; a link
// with anything more than q, or to another drive, is left to the shell to load.
test.skipIf(!CHROME)("photos: a memory's link opens the search on its day, and leaves the URL; an open page routes it in place", async () => {
  const a = await firstDevice(await serve())
  await a.pick(await picture(a, "today.jpg"))
  expect(await a.until(`${record("today.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  const day = (ms: number) => a.ev<string>(`(() => { const d = new Date(${ms}); return d.toLocaleString("en-US", { month: "short" }).toLowerCase() + " " + d.getDate() })()`) // the page's clock: bun test runs in UTC
  const year = new Date().getFullYear()
  const hits = "document.querySelectorAll('#seekpane .th[data-act=photo]').length"
  await a.open(`/photos?q=${encodeURIComponent(`${await day(Date.now())} ${year}`)}`)
  expect(await a.until(`${hits} === 1`)).toBe(true)
  expect(await a.ev("location.pathname + location.search")).toBe("/photos")
  await a.open(`/photos?q=${encodeURIComponent(await day(Date.now()))}`)
  expect(await a.until(`${hits} === 1`)).toBe(true)
  for (const q of [await day(Date.now() + 864e5), `${await day(Date.now())} ${year - 1}`]) {
    await a.open(`/photos?q=${encodeURIComponent(q)}`)
    expect(await a.until("!!document.querySelector('#seekpane .seek-note')")).toBe(true)
    expect(await a.ev(hits)).toBe(0)
  }

  await a.ev("import('/app.js').then((m) => { window.__samePage = true; m.dispatch({ type: 'go', app: 'files', path: '/' }); return 1 })")
  const route = (href: string) => a.ev<boolean>(`window.driveOpen(${JSON.stringify(href)})`)
  expect([await route(`/photos?q=${encodeURIComponent(await day(Date.now()))}&claim=x`), await route("http://example.com/photos?q=sep%201"), await route("/photos#give=vbrajon.0123.k")]).toEqual([false, false, false]) // a give link must load: transfer.js reads its fragment at load
  expect(await route(`/photos?q=${encodeURIComponent(await day(Date.now()))}`)).toBe(true)
  expect(await a.until(`${hits} === 1`)).toBe(true)
  expect(await a.ev("import('/app.js').then((m) => [window.__samePage, location.pathname + location.search, m.state.app])")).toEqual([true, "/photos", "photos"])

  // Filed under another year's folder, a photo with no taken time sits in that year in the gallery; its memory — dated
  // by its own mtime, as the shells date it — still finds it, and counts it once.
  await a.ev(`import('/app.js').then(async (m) => { const { drive } = await import('/drive.js'); await drive.journal({ op: "mv", from: "/photos/${year}/today.jpg", to: "/photos/2019/today.jpg" }); await m.refreshDrive(); return 1 })`)
  expect(await a.until(`${record("today.jpg")}.then((e) => e?.path === "/photos/2019/today.jpg")`)).toBe(true)
  expect(await route(`/photos?q=${encodeURIComponent(`${await day(Date.now())} ${year}`)}`)).toBe(true)
  expect(await a.until(`${hits} === 1`)).toBe(true)
}, 60_000)

// The index reports every item it reads ("reading text 600/12000", seek.onchange): the search pane over the gallery
// keeps its hits and its scroll through it — the progress is the pill's, not a repaint of what was found.
test.skipIf(!CHROME)("photos: the index's progress leaves the search pane where it was scrolled", async () => {
  const a = await firstDevice(await serve())
  await a.pick(await picture(a, "keep.jpg"))
  expect(await a.until(`${record("keep.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  const hits = "document.querySelectorAll('#seekpane .th[data-act=photo]').length"
  const pane = "document.querySelector('#seekpane .view')"
  await a.open(`/photos?q=${new Date().getFullYear()}`)
  expect(await a.until(`${hits} === 1`)).toBe(true)
  // Scrolled to the bottom of a pane short enough to scroll: a repaint empties the months (their tiles come with the
  // next window fill), and the browser would clamp the scroll to the chips above them.
  await a.ev(`${pane}.style.height = '60px'; ${pane}.scrollTop = 1e6; 1`)
  const y = await a.ev<number>(`${pane}.scrollTop`)
  expect(y).toBeGreaterThan(0)
  await a.ev("import('/apps/photos/seek.js').then((m) => { for (const n of [1, 2]) { m.seek.state = `reading text ${n}/2`; m.seek.onchange() } return 1 })")
  expect(await a.ev(`[${pane}.scrollTop, ${hits}, document.getElementById('workbadge')?.textContent]`)).toEqual([y, 1, "reading text 2/2"])
}, 60_000)

// Settings › Photos counts the index against the library: the film with no strip and the poster nobody read are
// "left", the id of a photo no longer here is not. A phone's browser (its UA) never builds: it reads the index in and
// shows the same counts.
test.skipIf(!CHROME)("photos: Settings counts the index, its filmstrips and its text against the library, on a desktop and a phone", async () => {
  const a = await firstDevice(await serve())
  await a.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] }) // no model download: the rows count, they never embed
  await a.pick(await picture(a, "one.jpg"))
  expect(await a.until(`${record("one.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  const b64 = await a.ev<string>(`(async () => {
    const c = document.createElement("canvas"); c.width = 320; c.height = 240; const x = c.getContext("2d")
    const rec = new MediaRecorder(c.captureStream(30), { mimeType: "video/mp4" }), parts = []
    rec.ondataavailable = (e) => parts.push(e.data)
    const done = new Promise((ok) => { rec.onstop = ok })
    rec.start(250)
    for (let i = 0; i < 60; i++) { x.fillStyle = "hsl(" + i * 4 + ", 80%, 50%)"; x.fillRect(0, 0, 320, 240); await new Promise((r) => requestAnimationFrame(r)) }
    rec.stop(); await done
    const buf = new Uint8Array(await new Blob(parts).arrayBuffer()); let s = ""; for (const b of buf) s += String.fromCharCode(b); return btoa(s) })()`)
  const film = join(dir("past-app-film-"), "film.mp4")
  writeFileSync(film, Buffer.from(b64, "base64"))
  await a.pick(film)
  expect(await a.until(`${record("film.mp4")}.then((e) => !!e)`)).toBe(true)
  // The text tower on disk (its names), search on, and an index another device built: the photo's vectors and its
  // text, the film's vectors, and a photo that left the library since — read, indexed, and not counted.
  const chunk = (part: string, body: string) => `(async () => { const m = await import("/apps/photos/seek.js"), { drive } = await import("/drive.js"), app = await import("/app.js")
    const id = (re) => Object.entries(app.owned).find(([, e]) => re.test(e.path))[0], gone = "f".repeat(32)
    const q = (k) => m.quantize8(Float32Array.from({ length: m.DIM }, (_, i) => Math.sin(i + k)))
    const vecs = (ids, n) => { const rows = [], scales = []; for (let v = 0; v < ids.length * n; v++) { const g = q(v); rows.push(g.row); scales.push(g.s) } return { ids, rows, scales } }
    const gz = async (b) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
    await drive.put("/${part}/" + Date.now() + "-aaaaaa", await gz(${body})); return 1 })()`
  await a.ev(`(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("seek-models", { create: true })
    for (const n of ["seek-text-encoder-384-fp16.onnx", "tok-embed-384.i8"]) await d.getFileHandle(n, { create: true })
    localStorage.seek = "1"; return 1 })()`)
  await a.ev(chunk("s", "m.packIndex(vecs([id(/one\\.jpg$/), id(/film\\.mp4$/), gone], m.VECS))"))
  await a.ev(chunk("ocr", "m.packText({ ids: [id(/one\\.jpg$/), gone], txt: ['carte vitale', 'gone'] })"))
  const rows = "[...document.querySelectorAll('.settings .section')].find((s) => s.querySelector('h2')?.textContent === 'Photos')?.querySelectorAll('.row') ?? []"
  const settings = async (last = "Photo text") => {
    await a.ev("import('/app.js').then((m) => { m.dispatch({ type: 'go', app: 'settings', path: '/drive' }); return 1 })")
    expect(await a.until(`[...${rows}].some((r) => r.querySelector('.name').textContent === ${JSON.stringify(last)}) && ![...${rows}].some((r) => /Looking|Counting/.test(r.querySelector('.meta')?.textContent))`)).toBe(true) // the model's names and the count land after the paint
    return a.ev<string[][]>(`[...${rows}].map((r) => [r.querySelector('.name').textContent, r.querySelector('.meta')?.textContent, ...[...r.querySelectorAll('button')].map((b) => b.textContent)])`)
  }
  await a.open() // a fresh page reads the chunks in with the index
  expect(await a.until("!document.querySelector('.lock')")).toBe(true)
  expect(await settings()).toEqual([["Library", "1 photos · 1 videos"], ["Photo search", "1 indexed"], ["Photo text", "1 text · 1 left"], ["Filmstrips", "0 indexed · 1 left"]])
  // A desktop's filmstrip pass wrote the film's moments; a phone opens the same drive. A phone holds the index only
  // while a search is open: its rows count from the last load (the photos), the text and the moments are not counted.
  await a.ev(chunk("f", "m.packIndex(vecs([id(/film\\.mp4$/) + '#0'], 1))"))
  const opened = "JSON.parse(localStorage.diagLog || '[]').filter((l) => /search index: opening/.test(l.msg)).length"
  const loads = await a.ev<number>(opened)
  await a.cdp("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" })
  await a.open()
  expect(await a.until("!document.querySelector('.lock')")).toBe(true)
  expect(await settings("Photo search")).toEqual([["Library", "1 photos · 1 videos"], ["Photo search", "1 indexed"]])
  expect(await a.ev<number>(opened)).toBe(loads) // the phone never loaded the index
}, 90_000)

// The model answers before the drive is in (the site's frame, a memory's link): its ids are none of an empty gallery's,
// and the pane said "No matches" for good. Now the gallery filled by the sync folds the same answer again — no second
// embed — and the note under "No matches" is the index's one line, not its count twice.
test.skipIf(!CHROME)("photos: a search answered before the gallery was in shows its hits once the gallery is", async () => {
  const a = await firstDevice(await serve())
  await a.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] })
  await a.pick(await picture(a, "sun.jpg"))
  expect(await a.until(`${record("sun.jpg")}.then((e) => !!e?.tk)`)).toBe(true)
  const hits = "document.querySelectorAll('#seekpane .th[data-act=photo]').length"
  const note = "document.querySelector('#seekpane .seek-note')?.innerText.split('\\n').filter(Boolean)"
  // The engine answers the photo's id at once; the drive is emptied under the page, as before its first sync.
  await a.ev(`(async () => { const m = await import("/app.js"), { seek } = await import("/apps/photos/seek.js")
    localStorage.seek = "1"
    const id = Object.entries(m.owned).find(([, e]) => e.path.endsWith("/sun.jpg"))[0]
    seek.load = async () => {}; seek.count = () => 1; seek.search = async () => [id]; seek.state = "1 indexed · 4 pending on desktop"
    window.__entries = m.state.entries; m.state.entries = {}
    m.dispatch({ type: "go", app: "photos", path: "/" }); m.dispatch({ type: "pq", value: "sunset" }); return 1 })()`)
  expect(await a.until(`${note}?.length === 2`)).toBe(true)
  expect(await a.ev(`[${hits}, ${note}]`)).toEqual([0, ["No matches", "1 indexed · 4 pending on desktop"]])
  await a.ev("import('/app.js').then((m) => { m.state.entries = window.__entries; m.render(); return 1 })") // the sync brings the drive in
  expect(await a.until(`${hits} === 1`)).toBe(true)
}, 60_000)

// A caption's words are the model's words too: "forest" in one Takeout paragraph ("…Institute of Forestry…") made
// every "forest …" query a filter on that one picture, and the model's forests vanished. Captions are evidence the
// search weighs (seek.search `texts`), never a filter: the model's answer stands. Metadata filters on a whole word
// of its own: "east" is not "EASTMAN KODAK" and "swit" not Switzerland (the model's, both — "east asian temple" read
// as Kodak's 13 photos ∩ the model's 60 temples, and was empty), "kodak" and "switzerland" are, and a chip's phrase
// is its words in a row ("people's republic of china").
test.skipIf(!CHROME)("photos: a caption word or the start of a metadata word does not filter the search; a whole one does", async () => {
  const a = await firstDevice(await serve())
  await a.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] })
  for (const n of ["lab.jpg", "path.jpg"]) { await a.pick(await picture(a, n)); expect(await a.until(`${record(n)}.then((e) => !!e?.tk)`)).toBe(true) }
  const hits = "document.querySelectorAll('#seekpane .th[data-act=photo]').length"
  const n = "document.querySelector('.hdr .bar .n')?.textContent"
  const hit = "import('/app.js').then((m) => m.owned[document.querySelector('#seekpane .th[data-act=photo]')?.dataset.id]?.path)"
  await a.ev(`(async () => { const m = await import("/app.js"), { drive } = await import("/drive.js"), { seek } = await import("/apps/photos/seek.js")
    localStorage.seek = "1"
    const id = (n) => Object.entries(m.owned).find(([, e]) => e.path.endsWith("/" + n))[0]
    const rec = { op: "meta", m: { [id("lab.jpg")]: { desc: "A seed health workshop with the National Institute of Forestry, Agriculture, and Livestock Research.", country: "People's Republic of China", cam: "EASTMAN KODAK COMPANY KODAK Z740 ZOOM DIGITAL CAMERA" } } }
    await drive.journal(rec); m.applyRec(m.owned, rec); m.state.entries = { ...m.owned }
    seek.load = async () => {}; seek.count = () => 2; seek.search = async (q) => (q === "nothing" ? [] : [id("path.jpg")]) // the model: whatever is asked, the other picture
    m.dispatch({ type: "go", app: "photos", path: "/" }); return 1 })()`)
  // The model's answer, whatever the words: a caption word, the start of a make, the start of a country.
  for (const q of ["forest path", "east asian temple", "peop"]) {
    await a.ev("import('/app.js').then((m) => { m.dispatch({ type: 'pq', value: 'nothing' }); return 1 })")
    expect(await a.until(`${hits} === 0 && ${n} === '0'`)).toBe(true)
    await a.ev(`import('/app.js').then((m) => { m.dispatch({ type: 'pq', value: ${JSON.stringify(q)} }); return 1 })`)
    expect(await a.until(`${hits} === 1 && ${n} === '1' && ${hit}.then((p) => /\\/path\\.jpg$/.test(p))`)).toBe(true)
  }
  // A whole word of the metadata: the filter, the model aside.
  for (const q of ["kodak", "People's Republic of China"]) {
    await a.ev(`import('/app.js').then((m) => { m.dispatch({ type: 'pq', value: ${JSON.stringify(q)} }); return 1 })`)
    expect(await a.until(`${hits} === 1 && ${n} === '1' && ${hit}.then((p) => /\\/lab\\.jpg$/.test(p))`)).toBe(true)
  }
}, 60_000)

// A picture's chips in the viewer: its year, its place, then the words it looks like — each counting what a tap on it
// shows, the search's own answer to the word (the metadata's count for a year or a place, the model's gated answer
// through the same filters for a word), and a tap puts the word in the field and shows that many.
test.skipIf(!CHROME)("photos: the viewer's chips count what a tap on them shows", async () => {
  const a = await firstDevice(await serve())
  await a.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] })
  for (const n of ["lab.jpg", "path.jpg"]) { await a.pick(await picture(a, n)); expect(await a.until(`${record(n)}.then((e) => !!e?.tk)`)).toBe(true) }
  const year = new Date().getFullYear()
  await a.ev(`(async () => { const m = await import("/app.js"), { drive } = await import("/drive.js"), { seek } = await import("/apps/photos/seek.js")
    localStorage.seek = "1"
    const id = (n) => Object.entries(m.owned).find(([, e]) => e.path.endsWith("/" + n))[0]
    const rec = { op: "meta", m: { [id("lab.jpg")]: { country: "Switzerland" } } }
    await drive.journal(rec); m.applyRec(m.owned, rec); m.state.entries = { ...m.owned }
    seek.load = async () => {}; seek.count = () => 2; seek.has = () => true; seek.similar = () => []; seek.warm = () => true
    seek.tags = async (x) => (x === id("lab.jpg") ? [{ word: "bench", p: 0.5 }, { word: "microscope", p: 0.2 }] : [])
    seek.search = async (q) => ({ bench: [id("lab.jpg"), id("path.jpg")], microscope: [id("lab.jpg")] })[q] ?? [] // the model: the bench is in both, the microscope in one
    m.dispatch({ type: "go", app: "photos", path: "/" }); return 1 })()`)
  expect(await a.until("document.querySelectorAll('.photos .th[data-act=photo]').length === 2")).toBe(true)
  await a.ev("import('/app.js').then((m) => { document.querySelector(`.photos .th[data-id=\"${Object.entries(m.owned).find(([, e]) => e.path.endsWith('/lab.jpg'))[0]}\"]`).click(); return 1 })")
  const chips = "[...document.querySelectorAll('.lightbox .about .tags .chip')].map((c) => c.textContent)"
  expect(await a.until(`${chips}.length === 4 && ${chips}.every((c) => /\\d$/.test(c))`)).toBe(true)
  expect(await a.ev(chips)).toEqual([`${year} 2`, "Switzerland 1", "Bench 2", "Microscope 1"])
  await a.ev("[...document.querySelectorAll('.lightbox .about .tags .chip')].find((c) => c.textContent.startsWith('Bench')).click(); 1")
  expect(await a.until("!document.querySelector('.lightbox') && document.querySelector('.pq')?.value === 'bench' && document.querySelector('.hdr .bar .n')?.textContent === '2'")).toBe(true)
}, 60_000)

// A phone shell (a fake DriveShell answering the photos and files bridges): one Back up covers the camera roll and a
// picked folder in one pass. A photo whose read fails stays owed — Settings says "1 left" — and the next pass takes
// it; a folder file changed on the phone replaces its drive entry, one path, the new bytes. Photos access denied
// leaves the folder to back up on its own, and Settings names the source that is down, never "up to date".
test.skipIf(!CHROME)("backup: one pass over the camera roll and a picked folder; a failure stays owed; a newer folder file replaces its entry; Photos denied leaves the folder running", async () => {
  const a = await firstDevice(await serve())
  await a.ev(`(() => {
    localStorage.driveBackupEvery = "off" // no unattended pass racing the button
    const reply = (id, v, err) => window.__driveNativeDone(id, err ? null : JSON.stringify(v ?? null), err ?? null) // the callback is registered before the bridge is called: a synchronous answer is fine
    const shell = window.__shell = { failB: true, denied: false, doc: "v1", docAt: ${Date.UTC(2021, 0, 1)} }
    const photo = { p1: btoa("photo a"), p2: btoa("photo b") }
    window.DriveShell = {
      photosList: (_, id) => shell.denied ? reply(id, null, "photos access denied") : reply(id, [{ id: "p1", name: "a.jpg", mtime: ${Date.UTC(2020, 5, 1)} }, { id: "p2", name: "b.jpg", mtime: ${Date.UTC(2020, 5, 2)} }]),
      photosExport: (_, id) => reply(id, null, "no export"),
      photosRead: (json, id) => { const p = JSON.parse(json).id; p === "p2" && shell.failB ? reply(id, null, "offline") : reply(id, photo[p]) },
      filesOp: (op, json, id) => reply(id, op === "filesTrees" ? [{ treeId: "t", name: "Docs" }] : op === "filesList" ? [{ id: "f1", relpath: "x.txt", size: shell.doc.length, mtime: shell.docAt }] : op === "filesRead" ? btoa(shell.doc) : null),
    }
    return 1 })()`)
  await a.ev("import('/app.js').then((m) => { m.dispatch({ type: 'go', app: 'settings', path: '/drive' }); return 1 })")
  expect(await a.until("!!document.querySelector('.settings [data-act=backup]')")).toBe(true)
  const backupMeta = "[...document.querySelectorAll('.settings .row')].find((r) => r.querySelector('.name')?.textContent === 'Back up').querySelector('.meta').textContent"
  const paths = "import('/app.js').then((m) => Object.values(m.owned).map((e) => e.path).filter((p) => !p.startsWith('/.')).sort())"

  let done = a.dialog()
  await a.click("backup")
  expect(await done).toEqual({ type: "alert", message: "Backed up 2/3.\nFailed:\nb.jpg: offline" })
  expect(await a.ev(paths)).toEqual(["/Docs/x.txt", "/photos/2020/a.jpg"])
  expect(await a.until(`${backupMeta} === "Camera roll, Docs · 1 left"`)).toBe(true)

  await a.ev(`(() => { Object.assign(window.__shell, { failB: false, doc: "v2 longer", docAt: ${Date.UTC(2021, 0, 2)} }); return 1 })()`)
  done = a.dialog()
  await a.click("backup")
  expect(await done).toEqual({ type: "alert", message: "Backed up 2 items." })
  expect(await a.ev(paths)).toEqual(["/Docs/x.txt", "/photos/2020/a.jpg", "/photos/2020/b.jpg"])
  expect([await a.read("x.txt"), await a.read("b.jpg")]).toEqual(["v2 longer", "photo b"])
  expect(await a.until(`${backupMeta} === "Camera roll, Docs · up to date"`)).toBe(true)
  // The drive row, same screen: the size as everywhere, a plain count: no locale separator.
  expect(await a.ev("[...document.querySelectorAll('.settings .row')].find((r) => r.querySelector('.name')?.textContent.startsWith('localhost')).querySelector('.meta').textContent")).toBe("23 B · 3 files")

  await a.ev(`(() => { Object.assign(window.__shell, { denied: true, doc: "v3 longer still", docAt: ${Date.UTC(2021, 0, 3)} }); return 1 })()`)
  done = a.dialog()
  await a.click("backup")
  expect(await done).toEqual({ type: "alert", message: "Backed up 1/1.\nFailed:\nCamera roll: photos access denied" })
  expect(await a.read("x.txt")).toBe("v3 longer still")
  expect(await a.until(`${backupMeta} === "Camera roll, Docs · Camera roll: photos access denied"`)).toBe(true)
}, 60_000)

// The core alone (no apps/ loads): a picture lands in the folder in view, nothing rides its record; Files previews it
// from the original; a URL naming an app nobody registered is a dead address, and Files answers it.
test.skipIf(!CHROME)("core alone: a picture lands where Files is, previews from the original; /photos falls back to Files", async () => {
  const port = await serve()
  const a = await firstDevice(port, false)
  await a.pick(await picture(a, "plain.jpg"))
  expect(await a.until(`${record("plain.jpg")}.then((e) => !!e)`)).toBe(true)
  expect(await a.ev(record("plain.jpg"))).toEqual({ path: "/plain.jpg", ph: false, tk: false })
  await a.ev("document.querySelector('.q-row[data-name=\"plain.jpg\"]').click(); 1")
  expect(await a.until("!!document.querySelector('.pv-pane img[data-fid].on')")).toBe(true)
  expect(await a.ev("[!!document.querySelector('.pv-pane img.blur'), document.querySelector('.pv-pane img[data-fid]').naturalWidth]")).toEqual([false, 640])
  await a.open("/photos")
  expect(await a.until("import('/app.js').then((m) => m.state.session === 'unlocked' && m.state.app === 'files' && location.pathname === '/')")).toBe(true)
}, 60_000)

// Every screen at a phone's width and a laptop's, with long names in every row kind (a file, a folder, a link, three
// devices, a trashed file): nothing scrolls sideways, nothing paints past the edge. The offenders are named by
// screen, width and element, so a broken page shows up here before anyone opens it on a phone.
test.skipIf(!CHROME)("layout: no screen scrolls sideways or paints off the edge, on a phone and a laptop", async () => {
  const a = await firstDevice(await serve())
  const long = "A very long name that goes on and on, as an exports folder or a photos title does when nobody shortened it"
  const file = (name: string, text: string) => { const p = join(dir("past-layout-file-"), name); writeFileSync(p, text); return p }
  await a.pick(file("short.txt", "short"))
  await a.pick(file("gone.txt", "gone"))
  await a.pick(await picture(a, "photo.jpg")) // stays in the gallery: the Photos screen needs a tile
  expect(await a.until("import('/app.js').then((m) => Object.keys(m.owned).length === 3)")).toBe(true)
  expect(await a.ev(`import('/app.js').then(async (m) => { const { drive } = await import('/drive.js')
    await drive.journal({ op: 'mv', from: '/short.txt', to: '/${long}/${long}.txt' })
    await drive.journal({ op: 'mv', from: '/gone.txt', to: '/${long} gone.txt' })
    await drive.journal({ op: 'meta', d: { d1: { model: 'MacIntel', name: '${long}' }, d2: { model: 'iPhone17,3 ${long}' }, d3: { model: 'MacIntel' } } })
    await m.refreshDrive()
    await drive.share({ prefix: '/${long}' }, { password: '', uses: null }, m.owned)
    await drive.journal({ op: 'rm', id: Object.keys(m.owned).find((k) => m.owned[k].path.endsWith(' gone.txt')) })
    await m.refreshDrive(); return 'seeded' }).catch((e) => e.message)`)).toBe("seeded")
  const go = (app: string, path: string) => `import('/app.js').then((m) => { m.dispatch({ type: 'go', app: '${app}', path: ${JSON.stringify(path)} }); return 1 })`
  const sel = (s: string) => `!!document.querySelector(${JSON.stringify(s)})`
  // Each screen: the steps to it, each an expression then what says it painted — the last is what the audit sees.
  const screens: [string, [string, string][]][] = [
    ["files", [[go("files", "/"), ".q-row"]]],
    ["folder + preview", [[go("files", `/${long}`), `.q-row[data-name="${long}.txt"]`], [`document.querySelector('.q-row[data-name="${long}.txt"]').click(); 1`, ".pv"]]],
    ["trash", [["document.querySelector('[data-act=pv-close]')?.click(); 1", "[data-act=search]"], [go("files", "/Trash"), ".q-row"]]],
    ["search", [["document.querySelector('[data-act=search]').click(); 1", ".q"], ["document.querySelector('.q').value = 'a'; document.querySelector('.q').dispatchEvent(new Event('input', { bubbles: true })); 1", ".searchpane .hit"]]],
    ["settings", [["document.querySelector('[data-act=palette-off]').click(); 1", "[data-act=search]"], [go("settings", "/"), ".settings .row"]]],
    ["settings/drive", [[go("settings", "/drive"), ".settings .row"]]],
    ["settings/access", [[go("settings", "/access"), ".settings [data-act=device-rename]"]]],
    ["settings/history", [[go("settings", "/history"), ".settings [data-act=day]"]]],
    ["photos", [[go("photos", "/photos"), ".photos .th"]]],
  ]
  // Off the edge: an element painted past the viewport, unless it sits in a strip that scrolls sideways on purpose
  // (the chips, the split panes). Sideways: any view or header wider than it is shown. A header's title under one of
  // its buttons, or wrapped below the header. Text spilling out of a block that does not clip it.
  const audit = `(() => {
    const W = innerWidth, bad = new Set()
    const tag = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).join('.') : '')
    const strip = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden') return true } return false } // scrolled or clipped on purpose: not painted past the edge
    const meets = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1
    for (const v of document.querySelectorAll('.hdr, .view, .searchpane, .sheet')) if (!v.classList.contains('split') && v.scrollWidth > v.clientWidth + 1) bad.add(tag(v) + ' scrolls sideways ' + v.scrollWidth + '>' + v.clientWidth)
    if (document.documentElement.scrollWidth > W + 1) bad.add('page scrolls sideways ' + document.documentElement.scrollWidth + '>' + W)
    for (const h of document.querySelectorAll('.hdr')) {
      const t = h.querySelector('.ttl'), box = h.getBoundingClientRect()
      if (!t || !box.height) continue
      const clip = t.getBoundingClientRect(), walk = document.createTreeWalker(t, NodeFilter.SHOW_TEXT), range = document.createRange()
      let text = null // where the words are: a centred short title stays clear of the buttons its box touches
      for (let n = walk.nextNode(); n; n = walk.nextNode()) { range.selectNodeContents(n); for (const q of range.getClientRects()) if (q.width) text = text ? { left: Math.min(text.left, q.left), right: Math.max(text.right, q.right), top: Math.min(text.top, q.top), bottom: Math.max(text.bottom, q.bottom) } : { left: q.left, right: q.right, top: q.top, bottom: q.bottom } }
      if (!text) continue
      const r = { left: Math.max(text.left, clip.left), right: Math.min(text.right, clip.right), top: Math.max(text.top, clip.top), bottom: Math.min(text.bottom, clip.bottom) }
      if (r.bottom > box.bottom + 1) bad.add(tag(h) + ': the title spills below the header')
      for (const b of h.querySelectorAll('button')) { const q = b.getBoundingClientRect(); if (!t.contains(b) && meets(r, q)) bad.add(tag(h) + ': the title (' + Math.round(r.left) + '..' + Math.round(r.right) + ') runs under ' + tag(b) + ' (' + Math.round(q.left) + '..' + Math.round(q.right) + ')') }
    }
    for (const el of document.querySelectorAll('.root *')) {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el)
      if (!r.width || !r.height || cs.visibility === 'hidden' || strip(el)) continue
      if (r.right > W + 1 || r.left < -1) bad.add(tag(el.parentElement) + ' > ' + tag(el) + ' off the edge ' + Math.round(r.left) + '..' + Math.round(r.right) + ' of ' + W)
      if (cs.display !== 'inline' && cs.overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1 && el.clientWidth) bad.add(tag(el) + ' spills ' + el.scrollWidth + '>' + el.clientWidth)
    }
    return [...bad].slice(0, 12)
  })()`
  const found: string[] = []
  const shots = process.env.SHOTS // SHOTS=<dir> bun test app.test.ts -t layout: one PNG per screen and width, to look at
  if (shots) mkdirSync(shots, { recursive: true })
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    await a.size(width, height)
    for (const [name, steps] of screens) {
      for (const [to, painted] of steps) {
        await a.ev(to)
        expect(await a.until(sel(painted)), `${name} @${width}: ${painted} never painted`).toBe(true)
      }
      for (const line of await a.ev<string[]>(audit)) found.push(`${name} @${width}: ${line}`)
      if (shots) writeFileSync(join(shots, `${name.replace(/\W+/g, "-")}@${width}.png`), Buffer.from((await a.cdp<{ data: string }>("Page.captureScreenshot")).data, "base64"))
    }
  }
  expect(found).toEqual([])
}, 120_000)

// The Source line is how a picture was made — Camera, Screenshot, Received — however few of one kind; a camera's name
// alone (an import's record, a head not read yet) counts as Camera. The cameras come out under Camera, as cities under
// a country: a tap on Camera lists every one after it (the line scrolls), a tap on one adds it to the field.
test.skipIf(!CHROME)("photos: the Source line is the shot kinds, and Camera chosen unfolds the cameras after it", async () => {
  const a = await firstDevice(await serve())
  await a.cdp("Fetch.enable", { patterns: [{ urlPattern: "*jsdelivr*" }, { urlPattern: "*r2.dev*" }] }) // no model download: the chips count, they never embed
  await a.ev(`(async () => { const m = await import("/app.js")
    const add = {}, t = Date.UTC(2020, 5, 1)
    for (let d = 0; d < 13; d++) for (let i = 0; i < 2; i++) add["d" + d + "_" + i] = { path: "/photos/2020/d" + d + "_" + i + ".jpg", size: 1, mtime: t, t, cam: "Device " + d, ...(d < 12 ? { shot: "camera" } : {}) }
    add.shot1 = { path: "/photos/2020/shot1.png", size: 1, mtime: t, t, shot: "screenshot" }
    m.state.entries = { ...m.state.entries, ...add }
    m.render(); return 1 })()`)
  await a.ev("document.querySelector('.q-row[data-path=\"/photos\"]').click(); 1")
  expect(await a.until("!!document.querySelector('.photos .th[data-act=photo]')")).toBe(true)
  await a.ev("document.querySelector('[data-act=search]').click(); 1")
  expect(await a.until("!!document.querySelector('#seekpane .facet')")).toBe(true)
  const source = "(() => { const f = [...document.querySelectorAll('#seekpane .facet')].find((f) => f.querySelector('.meta').textContent === 'Source'); return [...f.querySelectorAll('.chip')].map((c) => (c.classList.contains('on') ? '*' : c.classList.contains('sub') ? '>' : '') + c.firstChild.textContent.trim() + ':' + c.querySelector('span').textContent) })()"
  expect(await a.ev(source)).toEqual(["Camera:26", "Screenshot:1"])
  await a.ev("[...document.querySelectorAll('#seekpane .chip')].find((c) => c.textContent.startsWith('Camera')).click(); 1")
  expect(await a.until("document.querySelector('.pq').value === 'Camera'")).toBe(true)
  expect(await a.ev(source)).toEqual(["*Camera:26", ...Array.from({ length: 13 }, (_, d) => `>Device ${d}:2`), "Screenshot:1"])
  await a.ev("[...document.querySelectorAll('#seekpane .chip')].find((c) => c.textContent.startsWith('Device 3')).click(); 1")
  expect(await a.until("document.querySelector('.pq').value === 'Camera Device 3'")).toBe(true)
  expect(await a.ev(source)).toEqual(["*Camera:26", ...Array.from({ length: 13 }, (_, d) => `${d === 3 ? "*" : ">"}Device ${d}:2`), "Screenshot:1"])
}, 60_000)
