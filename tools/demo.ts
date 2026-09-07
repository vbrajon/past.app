// Demo drive for the design deck: a local authorizer on a seeded fs store, unlocked by a fixed recovery code.
//   bun tools/demo.ts            → http://127.0.0.1:8091/?code=1234-5678-9abc-def0-1234-5678-9abc-def0
// The drive lives in tools/data/demo/ (gitignored) and is rebuilt when missing. www/design/design.js frames this origin.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { drive } from "../www/drive.js"

const ROOT = join(import.meta.dir, "..")
const DRIVE = join(import.meta.dir, "data", "demo")
const PORT = Number(process.env.PORT ?? 8091)
const ORIGIN = `http://127.0.0.1:${PORT}`
export const CODE = "1234-5678-9abc-def0-1234-5678-9abc-def0"

function seedEntries() {
  const entries: Record<string, { o: string; path: string; size: number; mtime: number }> = {}
  let n = 0
  for (let y = 2024; y >= 2019; y--) {
    for (let m = 12; m >= 1; m--) {
      const count = m === 7 ? 28 : 12
      for (let d = 1; d <= count; d++) {
        const id = "p" + n++
        entries[id] = { o: id, path: `/Photos/${y}/${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}.jpg`, size: 1_800_000 + n * 97, mtime: Date.UTC(y, m - 1, d) }
      }
    }
  }
  for (const [folder, count] of [["Archive", 48], ["Notes", 12], ["Music", 30], ["Videos", 9]] as const) {
    for (let i = 1; i <= count; i++) entries["f" + n] = { o: "f" + n++, path: `/${folder}/item-${String(i).padStart(2, "0")}`, size: 4096 * i, mtime: Date.now() - i * 86400000 }
  }
  return entries
}

async function hkdfBits(secret: Uint8Array, info: string) {
  const k = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(info) }, k, 256))
}

if (import.meta.main) {
  const fresh = !existsSync(join(DRIVE, ".auth", "state.json"))
  if (fresh) {
    drive.mk = crypto.getRandomValues(new Uint8Array(32))
    const material = new TextEncoder().encode(CODE.replaceAll("-", ""))
    const envelope = await drive.sealMK(material)
    const proof = Buffer.from(await hkdfBits(material, "drive-recovery-proof")).toString("base64url")
    mkdirSync(join(DRIVE, ".auth"), { recursive: true })
    writeFileSync(join(DRIVE, ".auth", "state.json"), JSON.stringify({ recovery: { pub: "", envelope, proof, label: "recovery", counter: 0, at: Date.now() } }))
  }

  const proc = Bun.spawn([process.execPath, join(ROOT, "server/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, STORE: "fs", DRIVE_ROOT: DRIVE, PORT: String(PORT), TLS_CERT: "", TLS_KEY: "" },
    stdout: "inherit",
    stderr: "inherit",
    stdin: "ignore",
  })
  while (true) {
    try { if ((await fetch(`${ORIGIN}/health`)).ok) break } catch {}
    await Bun.sleep(50)
  }

  if (fresh) {
    const real = globalThis.fetch.bind(globalThis)
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => real(typeof input === "string" && input.startsWith("/") ? ORIGIN + input : input, init)) as typeof fetch
    await drive.recover(CODE)
    await drive.compact({ entries: seedEntries() }, "")
    console.log("seeded", DRIVE)
  }
  console.log(`${ORIGIN}/?code=${CODE}`)
  await proc.exited
}
