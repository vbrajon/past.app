// Crash reports, hosted only: the worker adds this module's tag to the page (hosted/worker.ts `page`), `past serve` does
// not. After a crash (MetricKit's, a lost web process, a death on screen) or a page error, the device sends what Settings ›
// History › Debug's Copy holds — numbers, crashes, the log — to past.app with its handle (hosted/reports.ts), ten times a day
// at most. The drive's content never goes: every string is scrubbed here, before it leaves, of paths, file names, quoted
// names, queries and tokens; only our own code's file names stay. On by default, Settings › History › Debug turns it off.
import { painted, register, render, version } from "../app.js"
import { foregroundDeaths, readReport, report } from "./settings.js"

const DAY = 86400e3
const PER_DAY = 10 // hosted/reports.ts keeps as many per handle; three hid a phone's fourth crash of the day
const LOG_MAX = 200
const WAIT_MS = 30e3 // after an error, what follows it joins the same report
const on = () => localStorage.reportsOff !== "1" // not `drive*`: forget() leaves it, a device's choice
const sentAt = () => Number(localStorage.reportsAt) || Date.now() - 7 * DAY // a first run sends the last week's, once
const shell = () => (window.webkit?.messageHandlers?.files ? "ios" : window.DriveShell ? "android" : "web")

// Drive content reaches the log through errors that name what failed: a path, a file, a folder in quotes, a signed URL.
const CODE = /\.(m?js|ts|css|html|json|wasm|swift|kt)(:\d+)*$/
const FILE = /\.(jpe?g|hei[cf]|png|gif|webp|tiff?|dng|raw|cr[23]|nef|arw|mov|mp4|m4v|avi|mkv|webm|3gp|mp3|m4a|wav|aac|flac|pdf|docx?|xlsx?|pptx?|key|pages|numbers|txt|md|rtf|csv|zip|tar|gz|7z|rar|ics|vcf|eml|psd|svg)$/i
function token(t) {
  const url = /https?:\/\/[^/]+/.exec(t)
  if (url) { const code = CODE.exec(t.replace(/\?.*/, "")) && t.replace(/\?.*/, "").split("/").pop(); return `${t.slice(0, url.index)}${url[0]}/${code || "…"}` } // `fn@https://…` (Safari's stack) keeps its `fn@`
  if (t.includes("/") && /[a-z]/i.test(t)) return CODE.test(t) ? t.split("/").pop() : "…"
  if (FILE.test(t.replace(/[.:;!]+$/, ""))) return "<file>"
  if (/@[\w-]+\.\w/.test(t) && !CODE.test(t)) return "<email>"
  if (/\?\S*=/.test(t)) return t.replace(/\?.*/, "?…")
  if (t.length >= 20 && /\d/.test(t) && /^[\w+/=-]+$/.test(t)) return "…" // keys, tokens, share ids
  return t
}
function scrub(s) {
  let out = s
    .replace(/(^|[\s(=:])(["'“‘])([^"'”’\n]*)(["'”’])(?=$|[\s),.;:])/g, (m, pre, a, inner, b) => (/^[\w$.#-]*$/.test(inner) ? m : `${pre}${a}…${b}`)) // 'shares' stays, "My trip" goes, can't stays
    .replace(/[^\s"'`()<>[\],]+/g, token)
  for (let was; was !== out;) { was = out; out = out.replace(/…(?: [\w'-]+){1,6} …/, "…") } // /Photos/Trip to Rome/x.jpg: the words between two halves
  return out
}
const deep = (v) => (typeof v === "string" ? scrub(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v)

const at = (line) => Date.parse(line.split(" ")[0])
const SIGNAL = / webcontent gone | page (error|reject) /
const crashTitle = (c) => { const d = c.diagnosticMetaData ?? {}; return `${c.kind} ${d.exceptionType != null ? `exception ${d.exceptionType} signal ${d.signal}` : "hang"}${d.terminationReason ? ` ${d.terminationReason.slice(0, 120)}` : ""}` }

// What happened since the last report, sent as one; nothing new, nothing sent.
let sending = null
export function check() {
  sending ??= (async () => {
    const since = sentAt(), today = JSON.parse(localStorage.reportsDay || "[]").filter((t) => t > Date.now() - DAY)
    if (!on() || today.length >= PER_DAY) return
    const r = await readReport()
    const log = (r.log ?? []).slice(-LOG_MAX).map((l) => l.replace(/^(\S+ page )\/\S* /, "$1")) // `page /<handle> …`: the handle goes with the report
    const crashes = (r.crashes ?? []).filter((c) => Date.parse(c.at) > since)
    const deaths = foregroundDeaths(log).filter((l) => at(l) > since)
    const lines = log.filter((l) => at(l) > since && SIGNAL.test(l))
    const first = crashes[0] ? crashTitle(crashes[0]) : [...deaths.map((l) => `died on screen after: ${l.split(" ").slice(1).join(" ")}`), ...lines.map((l) => l.split(" ").slice(1).join(" "))][0]
    if (!first) return
    const body = { v: version?.v ?? "", shell: shell(), ua: navigator.userAgent, ...deep({ title: first.slice(0, 300), cpu: r.cpu, ram: r.ram, thermal: r.thermal, lowPower: r.lowPower, metrics: r.metrics, crashes, log }) }
    const res = await fetch("report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), keepalive: true })
    if (res.ok || res.status === 429) { localStorage.reportsAt = String(Date.now()); localStorage.reportsDay = JSON.stringify([...today, Date.now()]) }
  })().catch(() => {}).finally(() => { sending = null })
  return sending
}
let later = 0
const soon = () => { clearTimeout(later); later = setTimeout(check, WAIT_MS) }
addEventListener("error", soon, true)
addEventListener("unhandledrejection", soon)

register("reporter", {
  opened: soon, // a shell's crash of the last run is in its report by now; MetricKit's, at this launch
  // In Debug, between the log and the trash: when this device last died (MetricKit's crash or hang, a death on screen).
  settings() {
    const last = report && Math.max(0, ...report.crashes.map((c) => Date.parse(c.at)), ...foregroundDeaths(report.log ?? []).map(at))
    return { title: "Debug", rows: [{
      name: "Crash reports",
      meta: !report ? "Reading…" : last ? `Last crash ${new Date(last).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : "No crash",
      choices: [{ label: "On", act: "reports-on", on: on() }, { label: "Off", act: "reports-off", on: !on() }],
    }] }
  },
  act(act) {
    if (act !== "reports-on" && act !== "reports-off") return false
    try { if (act === "reports-off") localStorage.reportsOff = "1"; else delete localStorage.reportsOff } catch {}
    painted.app = ""; render()
    return true
  },
})
