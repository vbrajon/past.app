// bun www/design/tools/logo.ts [concept...]   env: N (images per concept, default 2), JOBS (parallel codex, default 4)
// Uses the ChatGPT subscription through `codex exec` (image_generation tool). Outputs mockups/logo/<concept>-<n>.png + index.html.
// Prints ChatGPT rate-limit usage before and after.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs"

const OUT = "mockups/logo"
const N = +(process.env.N ?? 2)
const JOBS = +(process.env.JOBS ?? 4)
const PALETTE = "exactly three flat brand colours: golden yellow #fbbc04, green #34a853, blue #4285f4"
const STYLE = "Minimal vector app icon, centered, generous margins, plain pure white background, no text, no letters, no watermark, crisp edges, symmetrical."
const P_REF = "/tmp/copy-logo-black.png"

const CONCEPTS: Record<string, { prompt: string; ref?: string }> = {
  triforce: { prompt: `Triforce mark: three equilateral triangles arranged in a larger triangle with an empty inverted triangle in the middle. Top triangle yellow, bottom-left green, bottom-right blue. Variant 1 sharp corners, variant 2 slightly rounded corners with small gaps between triangles. ${PALETTE}. ${STYLE}` },
  "triforce-glass": { prompt: `Triforce mark: three equilateral triangles arranged in a larger triangle with a hollow center. Rendered as translucent frosted glass slabs with soft inner glow, subtle depth, iOS-style app icon on a rounded square, top slab yellow, left green, right blue. ${PALETTE}. Centered, no text.` },
  "triforce-lock": { prompt: `Triforce mark: three equilateral triangles (yellow top, green left, blue right) forming a larger triangle; the empty inverted center triangle contains a small dark keyhole, hinting at encryption. ${PALETTE}. ${STYLE}` },
  prism: { prompt: `A single thin white-to-grey beam of light enters a glass triangular prism from the left and exits on the right split into three parallel beams: yellow, green, blue. Prism drawn as a clean outlined equilateral triangle. ${PALETTE}. ${STYLE}` },
  "prism-3": { prompt: `Three small glass triangular prisms stacked in a triforce arrangement (one on top, two below). One light ray enters the top prism and refracts down through the two lower prisms, leaving as three coloured rays: yellow, green, blue. ${PALETTE}. ${STYLE}` },
  tricorne: { prompt: `Pirate tricorne hat seen from above, simplified to a rounded three-cornered shape; each of the three brim corners is a different colour: yellow, green, blue, with a dark navy crown in the center. ${PALETTE}. ${STYLE}` },
  "tricorne-side": { prompt: `Pirate tricorne hat, front three-quarter view, bold flat vector, brim folded into three points; left point green, right point blue, top edge yellow, hat body deep navy. ${PALETTE}. ${STYLE}` },
  "p-circle": { ref: P_REF, prompt: `Reproduce the attached bold letter P silhouette exactly, black on white, same proportions. Inside its small rounded counter, place a circular disc split into three equal sectors: yellow, green, blue. ${PALETTE}. Flat vector, no shading, no other text.` },
  "p-triforce": { ref: P_REF, prompt: `Reproduce the attached bold letter P silhouette exactly, black on white, same proportions. Replace its small rounded counter with a tiny triforce: three triangles yellow, green, blue. ${PALETTE}. Flat vector, no other text.` },
  triquetra: { prompt: `Triquetra knot made of three interlocking rounded triangular loops, each loop one colour: yellow, green, blue, overlapping like a sync symbol. ${PALETTE}. ${STYLE}` },
  origami: { prompt: `Origami folded paper triangle with three visible faces, each face one colour: yellow, green, blue, subtle fold lines, reads as a folder or envelope. ${PALETTE}. ${STYLE}` },
  cube: { prompt: `Isometric cube, the three visible faces coloured yellow (top), green (left), blue (right), reading as a storage box. ${PALETTE}. ${STYLE}` },
  venn: { prompt: `Three overlapping circles in a triangle arrangement, yellow, green, blue, with the central overlap forming a small white triangle, flat shapes without transparency blending. ${PALETTE}. ${STYLE}` },
  shield: { prompt: `Rounded shield outline, inside it a triforce of three triangles yellow, green, blue, shield stroke dark navy. ${PALETTE}. ${STYLE}` },
}

type Usage = { rate_limit: { primary_window: { used_percent: number; reset_after_seconds: number }; secondary_window: { used_percent: number; reset_after_seconds: number } } }
async function usage(): Promise<string> {
  const auth = JSON.parse(readFileSync(`${process.env.HOME}/.codex/auth.json`, "utf8")) as { tokens: { access_token: string; account_id: string } }
  const r = await fetch("https://chatgpt.com/backend-api/wham/usage", { headers: { Authorization: `Bearer ${auth.tokens.access_token}`, "chatgpt-account-id": auth.tokens.account_id, "User-Agent": "codex_cli_rs/0.153.4" } })
  if (!r.ok) return `usage unavailable (${r.status})`
  const u = ((await r.json()) as Usage).rate_limit
  return `5h ${u.primary_window.used_percent}% (reset ${Math.round(u.primary_window.reset_after_seconds / 60)} min) · 7d ${u.secondary_window.used_percent}% (reset ${Math.round(u.secondary_window.reset_after_seconds / 3600)} h)`
}

async function generate(name: string, c: { prompt: string; ref?: string }) {
  const files = Array.from({ length: N }, (_, i) => `${OUT}/${name}-${i + 1}.png`)
  const task = `Use your image_generation tool to generate ${N} distinct 1024x1024 image variants of this brief, one call per variant, changing composition or corner rounding between variants:\n\n${c.prompt}\n\nSave the ${N} PNGs to ${files.join(", ")} at 1024x1024. Do not edit any other file. Reply only with the saved paths.`
  const args = ["exec", task, "-s", "workspace-write", "-C", process.cwd(), "-m", "gpt-6-astra", "--skip-git-repo-check", ...(c.ref ? ["-i", c.ref] : [])]
  const p = Bun.spawn(["codex", ...args], { stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  const made = files.filter((f) => existsSync(f))
  console.log(`${name}: ${made.length}/${N} files, exit ${code}${made.length < N ? `\n${(out + err).split("\n").slice(-8).join("\n")}` : ""}`)
}

mkdirSync(OUT, { recursive: true })
console.log("usage before:", await usage())
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CONCEPTS)
const queue = [...names]
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let n = queue.shift(); n; n = queue.shift()) await generate(n, CONCEPTS[n])
}))
const rows = Object.keys(CONCEPTS)
  .map((n) => {
    const imgs = Array.from({ length: N }, (_, i) => `${n}-${i + 1}.png`).filter((f) => existsSync(`${OUT}/${f}`))
    return imgs.length ? `<section><h2>${n}</h2><p>${CONCEPTS[n].prompt}</p>${imgs.map((f) => `<img src="${f}">`).join("")}</section>` : ""
  })
  .join("\n")
writeFileSync(`${OUT}/index.html`, `<!doctype html><meta charset=utf-8><title>logo</title><style>body{font:14px system-ui;margin:24px}section{margin-bottom:32px}img{width:256px;margin:4px;border:1px solid #eee}p{color:#666;max-width:900px}</style>${rows}`)
console.log("usage after:", await usage())
