// The whole first journey, in a real browser against `past serve`: the lock screen, the first passkey (a CDP virtual
// authenticator with PRF), the paper code, an upload, a reload that opens on the passkey alone, then a second device
// that has no passkey — the code opens it, the drive offers a passkey, and the file reads back there. What `/welcome`
// adds on past.app (Stripe, the handle, the claim link) is signup.test.ts; from the claim on, hosted and self-host
// share this path. Needs a Chromium in /Applications (or CHROME=<binary>); skipped otherwise.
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

// Ports the OS hands out, not guesses in a range: the authorizer suite runs beside this one.
const freePort = () => { const p = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const port = p.port; p.stop(true); return port }
const port = freePort()
const health = () => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())
// Two processes come up on their own clock: the poll names what it waits for, and a miss says which.
async function ready<T>(url: string): Promise<T> {
  for (let i = 0; i < 200; i++) { try { const r = await fetch(url); if (r.ok) return r.json() as Promise<T> } catch {} await Bun.sleep(100) }
  throw new Error(`${url} never answered`)
}

// CDP over Bun's WebSocket: one connection, flat sessions. Dialogs are accepted as they open and handed to whoever waits.
type Dialog = { type: string; message: string }
type Msg = { id?: number; method?: string; params?: Dialog; sessionId?: string; result?: unknown; error?: unknown }
async function browser() {
  const dbg = freePort()
  procs.push(Bun.spawn([CHROME!, "--headless=new", `--remote-debugging-port=${dbg}`, `--user-data-dir=${dir("past-onboarding-browser-")}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdout: "ignore", stderr: "ignore" }))
  const ws = new WebSocket((await ready<{ webSocketDebuggerUrl: string }>(`http://127.0.0.1:${dbg}/json/version`)).webSocketDebuggerUrl)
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
  }
  // A tab in its own profile with its own (empty) authenticator: a device.
  async function device() {
    const { browserContextId } = await send<{ browserContextId: string }>("Target.createBrowserContext")
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    for (const m of ["Page.enable", "Runtime.enable", "WebAuthn.enable"]) await send(m, {}, sessionId)
    await send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true } }, sessionId)
    const ev = async <T>(expression: string): Promise<T> => (await send<{ result: { value: T } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value
    // The page repaints on its own events; the expression names the state waited for, the timeout names the miss.
    const until = async (expression: string) => { for (const t0 = Date.now(); Date.now() - t0 < 15_000;) { if (await ev<boolean>(expression)) return true; await Bun.sleep(100) } return false }
    return {
      ev, until,
      dialog: () => { const w = Promise.withResolvers<Dialog>(); dialogs.set(sessionId, [...(dialogs.get(sessionId) ?? []), w]); return w.promise },
      open: () => send("Page.navigate", { url: `http://localhost:${port}/` }, sessionId).then(() => until("!!document.querySelector('.lock, .q-row')")),
      reload: () => send("Page.reload", {}, sessionId),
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

test.skipIf(!CHROME)("first device: passkey, paper code, upload, reload; second device: code, passkey offered, file readable", async () => {
  procs.push(Bun.spawn([process.execPath, join(import.meta.dir, "cli/past.ts"), "serve"], { cwd: import.meta.dir, env: { ...process.env, STORE: "fs", DRIVE_ROOT: dir("past-onboarding-drive-"), PORT: String(port), TLS_CERT: "", TLS_KEY: "" }, stdout: "ignore", stderr: "ignore" }))
  expect(await ready(`http://127.0.0.1:${port}/health`)).toEqual({ ok: true, creds: 0, recovery: false, store: "fs" })
  const { device } = await browser()

  // A fresh drive: the lock screen, Unlock creates the passkey, the paper code is shown once.
  const a = await device()
  await a.open()
  expect(await a.lock()).toBe(`Past\nlocalhost:${port}\nUnlock\nRecovery code`)
  const paper = a.dialog()
  await a.click("unlock")
  const code = (await paper).message.match(/[0-9a-f]{4}(?:-[0-9a-f]{4}){7}/)?.[0]
  expect(await paper).toEqual({ type: "alert", message: expect.stringContaining(`Keep it somewhere safe:\n\n${code}`) })
  expect([await a.lock(), await health()]).toEqual([null, { ok: true, creds: 1, recovery: true, store: "fs" }])

  // An upload lands as a row; a reload opens on the passkey alone, no button.
  const file = join(dir("past-onboarding-file-"), "hello.txt")
  writeFileSync(file, "hello from device A")
  await a.pick(file)
  expect(await a.lists("hello.txt")).toBe(true)
  await a.reload()
  expect([await a.lists("hello.txt"), await a.lock()]).toEqual([true, null])

  // A second device holds no passkey: Unlock fails in the authenticator and the lock screen stays as it was; the code
  // opens the drive, the drive offers a passkey, and the bytes read back here.
  const b = await device()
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
  expect(await health()).toEqual({ ok: true, creds: 2, recovery: true, store: "fs" })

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
  // The page: devices by last write (A wrote, B did not), the ways in, the two passkeys, the paper code.
  await b.ev("import('/app.js').then((m) => m.dispatch({ type: 'go', app: 'settings', path: '/devices' }))")
  await b.until("document.querySelectorAll('.settings .section')[2]?.querySelectorAll('.row').length === 2")
  const rows = await b.ev<string[][]>("[...document.querySelectorAll('.settings .section')].map((s) => [...s.querySelectorAll('.row .name')].map((n) => n.textContent))")
  expect(rows).toEqual([reg.names, ["Add this device", "Add a computer", "Recovery code"], ["MacIntel", "MacIntel"], ["paper"]])
  expect(await b.ev<string[]>("[...document.querySelectorAll('.settings .section')[0].querySelectorAll('.row .meta')].map((n) => n.textContent)")).toEqual([expect.stringMatching(/^1 files · \d/), "this device · 0 files · passkey MacIntel"])
}, 90_000)
