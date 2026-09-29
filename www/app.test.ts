// The app in a real browser against `past serve`. First the whole first journey: the lock screen, the first passkey
// (a CDP virtual authenticator with PRF), the paper code, an upload, a reload that opens on the passkey alone, then a
// second device that has no passkey — the code opens it, the drive offers a passkey, and the file reads back there.
// Then the explorer's contract with the apps: what an upload and a preview are with every app in, and with none
// (a device whose apps/ never load: the core alone). What `/welcome` adds on past.app (Stripe, the handle, the claim
// link) is signup.test.ts; from the claim on, hosted and self-host share this path. Needs a Chromium in /Applications
// (or CHROME=<binary>); skipped otherwise.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
    const ev = async <T>(expression: string): Promise<T> => (await send<{ result: { value: T } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value
    // The page repaints on its own events; the expression names the state waited for, the timeout names the miss.
    const until = async (expression: string) => { for (const t0 = Date.now(); Date.now() - t0 < 15_000;) { if (await ev<boolean>(expression)) return true; await Bun.sleep(100) } return false }
    return {
      ev, until,
      dialog: () => { const w = Promise.withResolvers<Dialog>(); dialogs.set(sessionId, [...(dialogs.get(sessionId) ?? []), w]); return w.promise },
      open: (path = "/") => send("Page.navigate", { url: `http://localhost:${port}${path}` }, sessionId).then(() => until("!!document.querySelector('.lock, .q-row, .photos')")),
      reload: () => send("Page.reload", {}, sessionId),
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
}, 90_000)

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
// `stream/<token>`, it plays, and a seek near the end reads where it lands — with no whole file in the page.
test.skipIf(!CHROME)("video: a film plays from the service worker's stream and seeks", async () => {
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
}, 60_000)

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
  expect([await route(`/photos?q=${encodeURIComponent(await day(Date.now()))}&claim=x`), await route("http://example.com/photos?q=sep%201")]).toEqual([false, false])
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
  // The drive row, same screen: whole units, a plain count: no locale separator.
  expect(await a.ev("[...document.querySelectorAll('.settings .row')].find((r) => r.querySelector('.name')?.textContent.startsWith('localhost')).querySelector('.meta').textContent")).toBe("0 MB · 3 files")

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
