import { expect, test } from "bun:test"
import { DIM, VECS, floatScores, floatScoresMulti, packIndex, quantize8, similarScores, topk, unpackIndex } from "./seek.js"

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

test("quantize8 dequantizes back to ~the unit vector", () => {
  const v = vec(7)
  const { row, s } = quantize8(v)
  const deq = Float32Array.from(row, (x) => x * s)
  expect(cos(v, deq)).toBeGreaterThan(0.9995)
})

test("grouped scoring: a photo wins via ANY of its views", () => {
  const groups = Array.from({ length: 60 }, (_, i) => photoGroup(i + 1))
  const rows = groups.flatMap((g) => g.rows)
  const scales = groups.flatMap((g) => g.scales)
  // query near photo 17's CROP 3 (not its global view)
  const noise = lcg(4242)
  const q = Float32Array.from(vec(17 + 1 + 3000), (x) => x + noise() * 0.3)
  const scores = floatScores(q, rows, scales, VECS)
  expect(scores.length).toBe(60)
  expect(topk(scores, 1)[0]).toBe(17)
})


test("multi-query fused scan equals per-query max", () => {
  const groups = Array.from({ length: 30 }, (_, i) => photoGroup(i + 1))
  const rows = groups.flatMap((g) => g.rows)
  const scales = groups.flatMap((g) => g.scales)
  const qs = [vec(500), vec(501), vec(502)]
  const fused = floatScoresMulti(qs, rows, scales, VECS)
  const manual = qs.map((q) => floatScores(q, rows, scales, VECS))
  for (let p = 0; p < 30; p++) {
    expect(fused[p]).toBeCloseTo(Math.max(...manual.map((m) => m[p])), 5)
  }
})
test("similar uses global views: self closest, skip works", () => {
  const groups = Array.from({ length: 40 }, (_, i) => photoGroup(i + 1))
  const rows = groups.flatMap((g) => g.rows)
  const scales = groups.flatMap((g) => g.scales)
  const s = similarScores(7, rows, scales, VECS)
  expect(s.length).toBe(40)
  expect(topk(s, 1)[0]).toBe(7)
  expect(topk(s, 1, 7)[0]).not.toBe(7)
})

test("pack/unpack roundtrip preserves ids, grouped rows, scales, version", () => {
  const ids = ["a".repeat(32), "b".repeat(32), "c".repeat(32)]
  const groups = ids.map((_, i) => photoGroup(i + 40))
  const got = unpackIndex(packIndex({ version: "123-abc", ids, rows: groups.flatMap((g) => g.rows), scales: groups.flatMap((g) => g.scales) }))
  expect(got.version).toBe("123-abc")
  expect(got.ids).toEqual(ids)
  expect(got.rows.length).toBe(ids.length * VECS)
  got.rows.forEach((r, i) => expect([...r]).toEqual([...groups[(i / VECS) | 0].rows[i % VECS]]))
  got.scales.forEach((s, i) => expect(s).toBeCloseTo(groups[(i / VECS) | 0].scales[i % VECS], 10))
})

test("unpack rejects foreign model, quant, view count, or corrupt payloads", () => {
  expect(unpackIndex(new TextEncoder().encode(`{"model":"other","dim":${DIM},"quant":"i8","vpp":${VECS},"ids":[],"bits":"","scales":""}`))).toBeNull()
  expect(unpackIndex(new TextEncoder().encode("not json"))).toBeNull()
  const ids = ["x".repeat(32)]
  const g = photoGroup(1)
  const packed = JSON.parse(new TextDecoder().decode(packIndex({ ids, rows: g.rows, scales: g.scales })))
  const single = { ...packed, vpp: 1 } // pre-crop single-vector chunks must be re-embedded, not half-loaded
  expect(unpackIndex(new TextEncoder().encode(JSON.stringify(single)))).toBeNull()
  const bad = { ...packed, bits: packed.bits.slice(4) }
  expect(unpackIndex(new TextEncoder().encode(JSON.stringify(bad)))).toBeNull()
})
