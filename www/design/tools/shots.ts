// Settings, screen by screen, at phone width: one PNG per page, what each says (sections, rows, buttons) and an
// index.html to flip through between design rounds. Needs agent-browser (brew install agent-browser) and the demo
// drive up (bun design/tools/demo.ts, in another terminal). design/shots/ is gitignored and goes up with a deploy:
// past.app/design/shots/settings/.
//   bun design/tools/shots.ts            → design/shots/settings/index.html
import { $ } from "bun"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CODE } from "./demo.ts"

const PORT = Number(process.env.PORT ?? 8091)
const ORIGIN = `http://127.0.0.1:${PORT}`
const OUT = join(import.meta.dir, "..", "shots", "settings")
const PAGES = ["", "drive", "access", "history"]
const WIDTH = 390 // an iPhone, CSS px; shots are 2×

type Row = { name: string; meta: string; inputs: string[]; buttons: string[] }
type Screen = { id: string; title: string[]; sections: { title: string; rows: Row[]; pre: string }[] }

// One profile across runs: the page's device id lives in localStorage, and a fresh one would journal a new device each time.
const ab = (...args: string[]) => $`agent-browser --session settings-shots --profile ${join(import.meta.dir, "data", "shots-profile")} ${args}`.text()
// The page, as data: the header's title, then every section of the view with its rows, each row's name, meta, inputs
// (by placeholder) and buttons (a lit choice marked ●).
const READ = `(() => {
  const t = (el) => el?.textContent.trim() ?? ""
  return {
    title: [...document.querySelectorAll(".hdr .ttl > *")].map(t).filter(Boolean),
    sections: [...document.querySelectorAll(".view.settings .section")].map((s) => ({
      title: t(s.querySelector("h2")),
      rows: [...s.querySelectorAll(".row")].map((r) => ({
        name: t(r.querySelector(".name")), meta: t(r.querySelector(".meta")),
        inputs: [...r.querySelectorAll("input")].map((i) => i.placeholder || i.type),
        buttons: [...r.querySelectorAll("button")].map((b) => t(b) + (b.classList.contains("on") ? " ●" : "")),
      })),
      pre: t(s.querySelector("pre")).slice(0, 160),
    })),
  }
})()`
// The view scrolls, not the page: a screenshot is the window, so the window grows to the view's whole height.
const HEIGHT = `(() => { const v = document.querySelector(".view"); return document.documentElement.clientHeight - v.clientHeight + v.scrollHeight })()`
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)

if (import.meta.main) {
  try { if (!(await fetch(`${ORIGIN}/health`)).ok) throw 0 } catch { console.error(`demo drive not up on ${ORIGIN}: bun design/tools/demo.ts`); process.exit(1) }
  mkdirSync(OUT, { recursive: true })
  // A daemon left by an earlier run keeps its own options (no profile) or hangs on its socket: close it, else kill it by its pid file.
  await ab("close").catch(() => {
    const home = join(process.env.HOME ?? "", ".agent-browser")
    try { process.kill(Number(readFileSync(join(home, "settings-shots.pid"), "utf8"))) } catch {}
    for (const f of ["pid", "sock", "engine"]) rmSync(join(home, `settings-shots.${f}`), { force: true })
  })
  const screens: Screen[] = []
  // The profile keeps the service worker's snapshot of the page (sw.js: one deploy, refreshed on a new version.json —
  // none on the demo): drop it, so the shots show the files as they are on disk.
  await ab("open", `${ORIGIN}/settings?code=${CODE}`)
  await ab("eval", "--json", `(() => { const { promise, resolve } = Promise.withResolvers(); const r = indexedDB.deleteDatabase("app-shell"); r.onsuccess = r.onerror = r.onblocked = resolve; return Promise.all([navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((x) => x.unregister()))), promise]).then(() => "done") })()`)
  for (const p of PAGES) {
    const id = p || "root"
    await ab("set", "viewport", String(WIDTH), "844", "2")
    await ab("open", `${ORIGIN}/settings/${p}?code=${CODE}`)
    await ab("wait", ".view.settings")
    await ab("wait", "2000") // the rows that land after the paint: creds, the storage estimate, the diag report
    await ab("set", "viewport", String(WIDTH), String(JSON.parse(await ab("eval", "--json", HEIGHT)).data.result), "2")
    await ab("wait", "300")
    await ab("screenshot", join(OUT, `${id}.png`))
    const s: Screen = { id, ...JSON.parse(await ab("eval", "--json", READ)).data.result }
    screens.push(s)
    console.log(`${s.title.join(" › ")}\n${s.sections.map((x) => `  ${x.title}\n${x.rows.map((r) => `    ${r.name}${r.meta ? ` · ${r.meta}` : ""}${r.inputs.map((i) => ` [${i}]`).join("")}${r.buttons.map((b) => ` (${b})`).join("")}`).join("\n")}`).join("\n")}`)
  }
  await ab("close")
  writeFileSync(join(OUT, "index.html"), `<!DOCTYPE html><meta charset="utf-8"><title>Settings · ${new Date().toLocaleString()}</title>
<style>
  body { margin: 0; padding: 16px; background: #111; color: #ddd; font: 13px/1.4 system-ui; display: flex; gap: 24px; align-items: flex-start; overflow-x: auto; }
  section { flex: none; width: ${WIDTH}px; } h2 { font-size: 14px; margin: 0 0 8px; } h3 { font-size: 11px; letter-spacing: .1em; text-transform: uppercase; color: #888; margin: 14px 0 4px; }
  img { display: block; border: 1px solid #333; border-radius: 12px; } ul { margin: 0; padding: 0 0 0 14px; } li { margin: 2px 0; } span { color: #888; }
  kbd { font: inherit; border: 1px solid #555; border-radius: 999px; padding: 0 6px; } i { color: #8ab; } pre { font-size: 10px; color: #777; white-space: pre-wrap; }
</style>
${screens.map((s) => `<section><h2>${esc(s.title.join(" › "))}</h2><img src="${s.id}.png" width="${WIDTH}" />
  ${s.sections.map((x) => `<h3>${esc(x.title)}</h3><ul>${x.rows.map((r) => `<li><b>${esc(r.name)}</b>${r.meta ? ` <span>${esc(r.meta)}</span>` : ""}${r.inputs.map((i) => ` <i>[${esc(i)}]</i>`).join("")}${r.buttons.map((b) => ` <kbd>${esc(b)}</kbd>`).join("")}</li>`).join("")}</ul>${x.pre ? `<pre>${esc(x.pre)}…</pre>` : ""}`).join("")}</section>`).join("\n")}`)
  console.log(join(OUT, "index.html"))
}
