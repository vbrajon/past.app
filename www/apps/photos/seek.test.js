import { expect, test } from "bun:test"
import { drive } from "../../drive.js"
import { DIM, VECS, floatScores, floatScoresMulti, normTxt, packIndex, packText, quantize8, queryHits, rrfTopk, seek, similarScores, textRanks, topk, unpackIndex, unpackText, wordScores } from "./seek.js"

// Deterministic pseudo-random vectors (LCG), roughly zero-centered like embeddings.
function lcg(seed) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) - 0.5
}
function vec(seed) {
  const r = lcg(seed)
  return Float32Array.from({ length: DIM }, r)
}
function cos(a, b) {
  let d = 0, na = 0, nb = 0
  for (let j = 0; j < DIM; j++) { d += a[j] * b[j]; na += a[j] * a[j]; nb += b[j] * b[j] }
  return d / Math.sqrt(na * nb)
}
// One photo = VECS views; view 0 (global) from `seed`, crops from seed+1000v.
function photoGroup(seed) {
  const qz = Array.from({ length: VECS }, (_, v) => quantize8(vec(seed + 1000 * v)))
  return { rows: qz.map((x) => x.row), scales: qz.map((x) => x.s) }
}
// Groups as an index holds them: one Int8Array of rows, one Float32Array of scales.
function flatten(groups) {
  const rows = groups.flatMap((g) => g.rows)
  const flat = new Int8Array(rows.length * DIM)
  rows.forEach((r, i) => flat.set(r, i * DIM))
  return { flat, scales: Float32Array.from(groups.flatMap((g) => g.scales)) }
}

test("quantize8 dequantizes back to ~the unit vector", () => {
  const v = vec(7)
  const { row, s } = quantize8(v)
  const deq = Float32Array.from(row, (x) => x * s)
  expect(cos(v, deq)).toBeGreaterThan(0.9995)
})

// A picture's words: a word fits through any of its three templates, the model's sigmoid gates them (a stranger sits
// near cosine 0: p ≈ 5e-8; a fit is cosine 0.1–0.25, where the sigmoid still tells them apart), the fit sorts them,
// `k` caps them.
test("wordScores: best template counts, the sigmoid gate drops strangers, order by fit", () => {
  const unit = (v) => { const n = Math.hypot(...v); return Float32Array.from(v, (x) => x / n) }
  const pic = unit(vec(1))
  const at = (seed, c) => { // a word at cosine c of the picture: c·pic + √(1−c²)·(a unit vector orthogonal to pic)
    const v = vec(seed), d = v.reduce((a, x, j) => a + x * pic[j], 0)
    const r = unit(Float32Array.from(v, (x, j) => x - d * pic[j]))
    return Float32Array.from(pic, (x, j) => c * x + Math.sqrt(1 - c * c) * r[j])
  }
  // word 0 fits through its third template only (0.14 → p ≈ 0.27); word 1 fits better, first template (0.20 → p ≈ 0.997); words 2-3 are strangers.
  const rows = [vec(10), vec(11), at(12, 0.14), at(20, 0.2), vec(21), vec(22), vec(30), vec(31), vec(32), vec(40), vec(41), vec(42)]
  const qz = rows.map(quantize8)
  const flat = new Int8Array(rows.length * DIM)
  qz.forEach((q, i) => flat.set(q.row, i * DIM))
  const words = { ids: ["through its third template", "closest", "stranger", "another stranger"], flat, scales: Float32Array.from(qz, (q) => q.s) }
  const { row, s } = quantize8(pic)
  const got = wordScores(row, s, words, 0.015, 5)
  expect(got.map((t) => [t.word, Math.round(t.p * 100)])).toEqual([["closest", 100], ["through its third template", 27]])
  expect(wordScores(row, s, words, 0.015, 1).map((t) => t.word)).toEqual(["closest"])
  expect(wordScores(row, s, words, 0.5).map((t) => t.word)).toEqual(["closest"])
})

test("grouped scoring: a photo wins via ANY of its views", () => {
  const groups = Array.from({ length: 60 }, (_, i) => photoGroup(i + 1))
  const { flat, scales } = flatten(groups)
  // query near photo 17's CROP 3 (not its global view)
  const noise = lcg(4242)
  const q = Float32Array.from(vec(17 + 1 + 3000), (x) => x + noise() * 0.3)
  const scores = floatScores(q, flat, scales, VECS)
  expect(scores.length).toBe(60)
  expect(topk(scores, 1)[0]).toBe(17)
})


test("multi-query fused scan equals per-query max", () => {
  const groups = Array.from({ length: 30 }, (_, i) => photoGroup(i + 1))
  const { flat: rows, scales } = flatten(groups)
  const qs = [vec(500), vec(501), vec(502)]
  const fused = floatScoresMulti(qs, rows, scales, VECS)
  const manual = qs.map((q) => floatScores(q, rows, scales, VECS))
  for (let p = 0; p < 30; p++) {
    expect(fused[p]).toBeCloseTo(Math.max(...manual.map((m) => m[p])), 5)
  }
})
test("similar uses global views: self closest, skip works", () => {
  const groups = Array.from({ length: 40 }, (_, i) => photoGroup(i + 1))
  const { flat, scales } = flatten(groups)
  const s = similarScores(7, flat, scales, VECS)
  expect(s.length).toBe(40)
  expect(topk(s, 1)[0]).toBe(7)
  expect(topk(s, 1, 7)[0]).not.toBe(7)
})

// Both shapes on the wire: v1 (JSON, base64) as every device wrote until now, v2 (bytes) as a device's own copy is
// kept — one reader, one result: one buffer of rows, scales as float32.
test("pack/unpack roundtrip preserves ids, grouped rows, scales, version — in v1 and v2", () => {
  const ids = ["a".repeat(32), "b".repeat(32), "c".repeat(32)]
  const groups = ids.map((_, i) => photoGroup(i + 40))
  const { flat, scales } = flatten(groups)
  for (const v2 of [false, true]) {
    const bytes = packIndex({ version: "123-abc", ids, rows: groups.flatMap((g) => g.rows), scales: groups.flatMap((g) => g.scales) }, v2)
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe(v2 ? "SEK2" : `{"mo`)
    const got = unpackIndex(bytes)
    expect([got.version, got.ids, [...got.flat], [...got.scales].map((s) => s.toFixed(6))]).toEqual(["123-abc", ids, [...flat], [...scales].map((s) => s.toFixed(6))])
    expect(unpackIndex(packIndex(got, v2))).toEqual(got) // a store's chunk re-packed (give, the fold) is the same chunk
  }
})

test("unpack rejects foreign model, quant, view count, or corrupt payloads", () => {
  expect(unpackIndex(new TextEncoder().encode(`{"model":"other","dim":${DIM},"quant":"i8","vpp":${VECS},"ids":[],"bits":"","scales":""}`))).toBeNull()
  expect(unpackIndex(new TextEncoder().encode("not json"))).toBeNull()
  const ids = ["x".repeat(32)]
  const g = photoGroup(1)
  const packed = JSON.parse(new TextDecoder().decode(packIndex({ ids, rows: g.rows, scales: g.scales }, false)))
  const single = { ...packed, vpp: 1 } // pre-crop single-vector chunks must be re-embedded, not half-loaded
  expect(unpackIndex(new TextEncoder().encode(JSON.stringify(single)))).toBeNull()
  const bad = { ...packed, bits: packed.bits.slice(4) }
  expect(unpackIndex(new TextEncoder().encode(JSON.stringify(bad)))).toBeNull()
  const v2 = packIndex({ ids, rows: g.rows, scales: g.scales }, true)
  expect(unpackIndex(v2.subarray(0, v2.length - 3))).toBeNull()
  expect(unpackIndex(v2, 1)).toBeNull()
})

// The index's buffers grow by doubling: what is scored is the rows in use, never the spare tail — a zero row would
// outrank every real one on a query with negative scores, and the result would name no photo.
test("search over a store with spare capacity names real photos only", async () => {
  const saved = { xfer: drive.xfer, ls: drive.ls, url: drive.url, mk: drive.mk }
  const box = new Map()
  drive.xfer = async (method, path, body) => {
    if (method === "PUT") { box.set(path, new Uint8Array(await new Response(body).arrayBuffer())); return { ok: true, status: 201 } }
    const b = box.get(path)
    return b ? { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer } : { ok: false, status: 404 }
  }
  drive.ls = async (prefix) => [...box.keys()].filter((k) => k.startsWith(`${prefix}/`)).map((k) => ({ path: k }))
  drive.url = async (_method, path) => path
  try {
    drive.mk = crypto.getRandomValues(new Uint8Array(32))
    const ids = ["7".repeat(32), "8".repeat(32), "9".repeat(32)]
    const groups = ids.map((_, i) => photoGroup(i + 70))
    await drive.put("/.seek", await new Response(new Blob([packIndex({ version: "1-aaaaaa", ids, rows: groups.flatMap((g) => g.rows), scales: groups.flatMap((g) => g.scales) })]).stream().pipeThrough(new CompressionStream("gzip"))).bytes())
    seek.unload() // a fresh store, whatever an earlier test loaded
    await seek.load()
    expect([seek.count(), seek.similar(ids[1], 12).sort()]).toEqual([3, [ids[0], ids[2]].sort()])
  } finally { Object.assign(drive, saved); seek.unload() }
})

test("normTxt folds case, accents, punctuation, whitespace", () => {
  expect(normTxt("  Carte   VITALE\u0301 ")).toBe("carte vitale")
  expect(normTxt("Sécurité")).toBe("securite")
  expect(normTxt("carte d'assurance maladie.")).toBe("carte d assurance maladie")
})

test("packText/unpackText roundtrip; reject foreign kinds and skew", () => {
  const got = unpackText(packText({ version: "9-z", ids: ["a", "b"], txt: ["carte vitale", ""] }))
  expect(got.version).toBe("9-z")
  expect(got.ids).toEqual(["a", "b"])
  expect(got.txt).toEqual(["carte vitale", ""])
  expect(unpackText(new TextEncoder().encode('{"kind":"other","ids":[],"txt":[]}'))).toBeNull()
  expect(unpackText(new TextEncoder().encode('{"kind":"ocr1","ids":["a"],"txt":[]}'))).toBeNull()
  expect(unpackText(new TextEncoder().encode("junk"))).toBeNull()
})

test("textRanks: EXACT tokens only — 'rib' never matches 'tribunal'", () => {
  const entries = [[0, "tribunal de commerce"], [1, "releve d identite bancaire rib"], [2, "crib notes"]]
  const r = textRanks("rib", entries)
  expect(r.get(1)).toBe(1)
  expect(r.has(0)).toBe(false)
  expect(r.has(2)).toBe(false)
  expect(textRanks("rib", [[0, "tribunal de commerce"]])).toBeNull()
})

test("textRanks: token hits ranked, phrase bonus wins, null when no match", () => {
  const entries = [[0, "assurance maladie carte vitale 123"], [1, "vitale seule"], [2, "menu du restaurant"]]
  const r = textRanks("Carte Vitale", entries)
  expect(r.get(0)).toBe(1) // both tokens + contiguous phrase
  expect(r.get(1)).toBe(2) // one token
  expect(r.has(2)).toBe(false)
  expect(textRanks("montagne", entries)).toBeNull()
  expect(textRanks("", entries)).toBeNull()
})

test("textRanks: high-df tokens are dropped — 'de' never drags documents into visual queries", () => {
  // "de" appears in most texts; "soleil"/"coucher" in none -> no informative match
  const entries = Array.from({ length: 20 }, (_, i) => [i, i < 15 ? "releve de compte banque de france" : "menu restaurant"])
  expect(textRanks("coucher de soleil", entries)).toBeNull()
  // but a rare token still matches even alongside dropped ones
  entries[3] = [3, "coucher de soleil sur la plage imprime"]
  const r = textRanks("coucher de soleil", entries)
  expect(r.get(3)).toBe(1)
  expect(r.size).toBe(1)
})

test("rrfTopk: no ranks preserves vector order; a text hit lifts a deep photo", () => {
  const scores = Float32Array.from({ length: 100 }, (_, i) => 1 - i / 100) // vector rank = index
  expect(rrfTopk(scores, null, 5)).toEqual([0, 1, 2, 3, 4])
  // photo 90 (vector rank 91) is the only literal match -> must enter top-3
  const fused = rrfTopk(scores, new Map([[90, 1]]), 3)
  expect(fused).toContain(90)
  // relative order of non-hit photos is untouched
  const rest = rrfTopk(scores, new Map([[90, 1]]), 10).filter((p) => p !== 90)
  expect(rest).toEqual([...rest].sort((a, b) => a - b))
})

// A query's answer is what fits, not a top-k: cosine 0.18 is p ≈ 0.98, 0.12 p ≈ 0.04 (out), 0.0 nothing; a literal
// hit below the gate stays in, and leads (rrfTopk); the best first; nothing fits, nothing.
test("queryHits: the gate admits what fits and what a text hit names, best first, nothing for nothing", () => {
  const scores = Float32Array.from([0.12, 0.18, 0.0, 0.16, 0.02])
  expect(queryHits(scores, null, 10)).toEqual([1, 3])
  expect(queryHits(scores, new Map([[4, 1]]), 10)).toEqual([4, 1, 3]) // a literal hit outranks the vector's best: "Vitale" printed on the card
  expect(queryHits(scores, null, 1)).toEqual([1])
  expect(queryHits(Float32Array.from([0.0, 0.05, 0.1]), null, 10)).toEqual([])
})

// A give link carries the search index of what it gives: only those ids, from every index (photos, film moments, read
// text), as the giver's chunks and compactions hold them. The taker writes them as chunks of its own drive, sealed
// under its key, that its next load folds in like any device's; a part no index knows is not read.
test("give/take: the given ids' rows reach the taker's drive as its own chunks", async () => {
  const saved = { xfer: drive.xfer, ls: drive.ls, url: drive.url, mk: drive.mk }
  const box = new Map()
  let home = "ann"
  drive.xfer = async (method, path, body) => {
    if (method === "PUT") { box.set(home + path, new Uint8Array(await new Response(body).arrayBuffer())); return { ok: true, status: 201 } }
    const b = box.get(home + path)
    return b ? { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer } : { ok: false, status: 404 }
  }
  drive.ls = async (prefix) => [...box.keys()].filter((k) => k.startsWith(`${home}${prefix}/`)).map((k) => ({ path: k.slice(home.length) }))
  drive.url = async (_method, path) => path
  const gz = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
  const gunz = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
  try {
    drive.mk = crypto.getRandomValues(new Uint8Array(32))
    const [p1, p2, p3] = ["1", "2", "3"].map((c) => c.repeat(32))
    const g = [photoGroup(1), photoGroup(2), photoGroup(3)]
    await drive.put("/.seek", await gz(packIndex({ version: "1-aaaaaa", ids: [p1, p2], rows: [...g[0].rows, ...g[1].rows], scales: [...g[0].scales, ...g[1].scales] })))
    await drive.put("/s/2-bbbbbb", await gz(packIndex({ ids: [p3], rows: g[2].rows, scales: g[2].scales })))
    const f = [photoGroup(4).rows[0], photoGroup(5).rows[0], photoGroup(6).rows[0]]
    await drive.put("/f/1-cccccc", await gz(packIndex({ ids: [`${p1}#0`, `${p1}#1`, `${p2}#0`], rows: f, scales: [1, 2, 3] })))
    await drive.put("/ocr/1-dddddd", await gz(packText({ ids: [p1, p2, p3], txt: ["carte vitale", "ticket", ""] })))
    const parts = {}
    await seek.give(async (name, bytes) => { parts[name] = bytes }, [p1, p3])

    home = "bob"
    const bob = crypto.getRandomValues(new Uint8Array(32))
    drive.mk = bob
    await seek.take({ link: { parts: [...Object.keys(parts), "x"] }, part: async (name) => parts[name] ?? gz(new TextEncoder().encode("{}")) })
    const read = async (dir, unpack) => Promise.all([...box.keys()].filter((k) => k.startsWith(`bob/${dir}/`)).map(async (k) => unpack(await gunz(await drive.get(k.slice(3))))))
    const [s] = await read("s", (b) => unpackIndex(b))
    const [fr] = await read("f", (b) => unpackIndex(b, 1))
    const [ocr] = await read("ocr", unpackText)
    expect([Object.keys(parts).sort(), s.ids, fr.ids, [...fr.scales], ocr.ids, ocr.txt, [...box.keys()].filter((k) => k.startsWith("bob/")).length]).toEqual([["f", "ocr", "s"], [p1, p3], [`${p1}#0`, `${p1}#1`], [1, 2], [p1, p3], ["carte vitale", ""], 3])
    expect([...s.flat]).toEqual([...flatten([g[0], g[2]]).flat])
  } finally { Object.assign(drive, saved); seek.unload() }
})
