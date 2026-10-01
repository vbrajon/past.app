// Seek — on-device semantic photo search. SigLIP2 runs in a Worker (WebGPU when
// available, wasm fallback); the host never sees plaintext, so embedding happens
// where the thumbs are decrypted: here. Each photo costs 96 bytes — a
// sign-binarized 768-d embedding. Text queries stay float (float·sign ranking
// keeps nearly all the recall at 1/16 the bytes); photo-to-photo is pure
// hamming, no model needed. Vectors are a disposable cache derived from thumbs,
// stored IN the drive like everything else: append-only encrypted chunks
// (s/<ts>-<rand>, writers never collide), compacted to /.seek — same doctrine
// as j/ + .index. Lose them, re-embed.
import { drive } from "../../drive.js"

const MODEL = "onnx-community/siglip2-base-patch16-384-ONNX" // 384px: 576 patches — small objects and text weigh in
const TF = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0"
export const DIM = 768
export const VECS = 5 // global + 4 quadrant crops per photo: secondary objects get their own vector
const QUANT = "i8" // per-vector-scaled int8: measured ±1 rank vs float; sign bits lost top-5 hits to rank ~60-90
// Fidelity of the image vectors to the stock tower. transformers.js on WebGPU at q4f16/fp16 answers vectors at
// cos ≈ 0.6 to the model (int8 wasm 0.84): a space the faithful text tower does not share. f32 (WebGPU or wasm,
// cos 0.999) and the shells' Core ML tower (ios/Drive/Index.swift, cos 0.9999) agree; chunks without this tag
// are dropped and re-embedded.
export const VIS = "f32"
// SigLIP's pairing head: sigmoid(scale · cosine + bias) is the model's own probability that a text fits a picture —
// calibrated across words, so one threshold serves every tag (seek-words.py prints both when it embeds the words).
const LOGIT_SCALE = 112.8
const LOGIT_BIAS = -16.77
const WORDS = "seek-words-384-2107.bin" // the vocabulary a picture is read against (seek-words.py): named by its count, a rebuild is a new name
const WORDS_VPP = 3 // one row per template (TEMPLATES below): a photo's word is the best of the three, like a query
const TAG_MIN = 0.015 // measured on the demo's 3.5k photos: 87% get a word, a median of 3; 0.03 left a quarter with none
// A query's answer is every photo at or above this, by the same head — the best of its views and templates, so junk
// still lands on a few. Measured on the demo (3.6k): sunset 96, temple 25, cat 28, bull 11, street 269; "zzz" 5,
// "qwerty" 10, "sqdkjnwcxkj" 0. At 0.03: sunset 105, temple 38 — and "zzz" 18. A fixed top-60 answered 60 to every word.
const QUERY_MIN = 0.05
const QUERY_MAX = 600 // what a pane will hold of "street" on a 30k library: the best of them
const FLUSH_N = 32 // vectors per s/ chunk: small enough that a crash loses little
// Fold chunks into /.seek beyond this — on a device that builds the index (seek.builds: a desktop page) only. A phone
// that folded wrote 73 MB from a web process iOS kills at will: one killed mid-PUT tore /.seek for every device.
const COMPACT_N = 8

// ---- vector core (pure) ----

// Normalize, then int8 with one scale per vector: dequant ≈ unit vector, so
// scale·(query · row) ≈ cosine. Sign-binarization was measured collapsing
// top-5 hits to rank 60-90 on a document-heavy 7.8k library; int8 tracks
// float within ±1 rank at 8x the bytes — still only ~6 MB for 8k photos.
export function quantize8(vec) {
  let n = 0
  for (let j = 0; j < DIM; j++) n += vec[j] * vec[j]
  n = Math.sqrt(n) || 1
  let m = 0
  for (let j = 0; j < DIM; j++) { const a = Math.abs(vec[j]) / n; if (a > m) m = a }
  const s = (m || 1e-8) / 127
  const row = new Int8Array(DIM)
  for (let j = 0; j < DIM; j++) row[j] = Math.max(-127, Math.min(127, Math.round(vec[j] / n / s)))
  return { row, s }
}

// Query stays float. Rows are flat (VECS per photo) in ONE Int8Array, row r at r * DIM: the photo's score is the
// MAX over its views — the crop that contains the object wins.
export function floatScores(q, flat, scales, vpp = 1) {
  const R = flat.length / DIM, n = (R / vpp) | 0
  const out = new Float32Array(n).fill(-Infinity)
  for (let r = 0; r < R; r++) {
    const at = r * DIM
    let d = 0
    for (let j = 0; j < DIM; j++) d += q[j] * flat[at + j]
    const s = d * scales[r]
    const g = (r / vpp) | 0
    if (s > out[g]) out[g] = s
  }
  return out
}

// Several query vectors, one pass over the rows: per-photo max across
// queries x views. One memory sweep instead of one per variant. `views` caps how
// many of a photo's views count — a whole picture as query needs the global one only.
export function floatScoresMulti(qs, flat, scales, vpp = 1, views = vpp) {
  const n = (flat.length / DIM / vpp) | 0
  const out = new Float32Array(n).fill(-Infinity)
  for (let g = 0; g < n; g++) {
    for (let v = 0; v < views; v++) {
      const r = g * vpp + v, at = r * DIM
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i]
        let d = 0
        for (let j = 0; j < DIM; j++) d += q[j] * flat[at + j]
        const s = d * scales[r]
        if (s > out[g]) out[g] = s
      }
    }
  }
  return out
}

// One picture against the GLOBAL view of each photo (row 0 of a group): whole-image likeness,
// not shared corners. int8·int8 dot, no model needed — the query row is one of the stored ones,
// a photo's own or a video moment's.
export function likeScores(q, qs, flat, scales, vpp = 1) {
  const n = (flat.length / DIM / vpp) | 0
  const out = new Float32Array(n)
  for (let p = 0; p < n; p++) {
    const at = p * vpp * DIM
    let d = 0
    for (let j = 0; j < DIM; j++) d += q[j] * flat[at + j]
    out[p] = d * qs * scales[p * vpp]
  }
  return out
}

export function similarScores(at, flat, scales, vpp = 1) {
  const r = at * vpp
  return likeScores(flat.subarray(r * DIM, (r + 1) * DIM), scales[r], flat, scales, vpp)
}

export function topk(scores, k, skip = -1) {
  const ids = []
  for (let i = 0; i < scores.length; i++) if (i !== skip) ids.push(i)
  ids.sort((a, b) => scores[b] - scores[a])
  return ids.slice(0, k)
}

// The words a picture looks like: its global view against every word's templates (the best of a word's three rows),
// SigLIP's own sigmoid as the probability, the words at or above `min` by probability, `k` at most. `row`/`qs`:
// the picture's int8 row and scale, as stored. Returns [{ word, p }].
export function wordScores(row, qs, words, min = TAG_MIN, k = 5) {
  const s = floatScores(Float32Array.from(row, (x) => x * qs), words.flat, words.scales, WORDS_VPP)
  const out = []
  for (let i = 0; i < s.length; i++) {
    const p = 1 / (1 + Math.exp(-(LOGIT_SCALE * s[i] + LOGIT_BIAS)))
    if (p >= min) out.push({ word: words.ids[i], p })
  }
  return out.sort((a, b) => b.p - a.p).slice(0, k)
}

// A chunk of the index: `ids`, their rows (`flat`, or `rows` — one Int8Array each — from a build's staging) and
// `scales`. Two shapes on the wire. v1 is JSON with the vectors in base64: a 30k-photo fold is a 148 MB document,
// and reading it as text (`TextDecoder`, `JSON.parse`, the `bits` string, the decode) peaks near 600 MB — what
// killed a phone's WebContent — and writing it, 1.3 GB. v2 is bytes: "SEK2", the header's length, the header
// (JSON: model, dim, quant, vis, vpp, version, ids), then the int8 rows, then the float32 scales. Every reader
// takes both. The store still gets v1 (`V2_STORE`) until every installed reader — this page's older build under
// sw.js, the shells' Index.swift — takes v2; a device's own local copy is v2 already.
const MAGIC = new TextEncoder().encode("SEK2")
export const V2_STORE = false
export function packIndex({ version = "", ids, rows, flat, scales }, v2 = V2_STORE) {
  if (!flat) { flat = new Uint8Array(rows.length * DIM); rows.forEach((r, i) => flat.set(new Uint8Array(r.buffer, r.byteOffset, DIM), i * DIM)) }
  const nRows = flat.length / DIM
  const vpp = ids.length ? (nRows / ids.length) | 0 : VECS
  const sc = new Float32Array(nRows)
  for (let i = 0; i < nRows; i++) sc[i] = scales[i]
  const head = { model: MODEL, dim: DIM, quant: QUANT, vis: VIS, vpp, version, ids }
  if (!v2) return new TextEncoder().encode(JSON.stringify({ ...head, bits: drive.b64enc(new Uint8Array(flat.buffer, flat.byteOffset, flat.length)), scales: drive.b64enc(new Uint8Array(sc.buffer)) }))
  const h = new TextEncoder().encode(JSON.stringify(head))
  const out = new Uint8Array(8 + h.length + flat.length + sc.byteLength)
  out.set(MAGIC, 0)
  new DataView(out.buffer).setUint32(4, h.length, true)
  out.set(h, 8)
  out.set(new Uint8Array(flat.buffer, flat.byteOffset, flat.length), 8 + h.length)
  out.set(new Uint8Array(sc.buffer), 8 + h.length + flat.length)
  return out
}

// null on any mismatch: a foreign model's, quantization's, fidelity's or view-count's
// vectors are not merged, just re-embedded (regenerable cache doctrine). `vpp` says which
// shape is expected: VECS for photos, one view for the moments of a film.
// Returns { version, ids, flat: Int8Array, scales: Float32Array } — one buffer, rows by offset.
export function unpackIndex(bytes, vpp = VECS) {
  const gate = (j) => j?.model === MODEL && j?.dim === DIM && j?.quant === QUANT && j?.vis === VIS && j?.vpp === vpp && Array.isArray(j.ids)
  if (bytes.length >= 8 && MAGIC.every((b, i) => bytes[i] === b)) {
    const hl = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)
    let j
    try { j = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + hl))) } catch { return null }
    if (!gate(j)) return null
    const nRows = j.ids.length * vpp, at = 8 + hl
    if (bytes.length !== at + nRows * DIM + nRows * 4) return null
    const sc = bytes.slice(at + nRows * DIM) // aligned copy: a Float32Array view needs a multiple of 4
    return { version: j.version || "", ids: j.ids, flat: new Int8Array(bytes.buffer, bytes.byteOffset + at, nRows * DIM), scales: new Float32Array(sc.buffer, 0, nRows) }
  }
  // v1: the vectors' base64 is decoded straight from the bytes — never the whole document as a string.
  const bits = field(bytes, "bits")
  if (!bits) return null
  let j
  try { j = JSON.parse(new TextDecoder().decode(bytes.subarray(0, bits[0])) + new TextDecoder().decode(bytes.subarray(bits[1]))) } catch { return null }
  if (!gate(j)) return null
  const flat = b64bytes(bytes, bits[0], bits[1])
  const sc = drive.b64dec(j.scales || "")
  const nRows = j.ids.length * vpp
  if (!flat || flat.length !== nRows * DIM || sc.length !== nRows * 4) return null
  return { version: j.version || "", ids: j.ids, flat: new Int8Array(flat.buffer, flat.byteOffset, flat.length), scales: new Float32Array(sc.slice().buffer, 0, nRows) }
}
// Where a top-level string field's value sits in JSON bytes: [start, end) of the quoted content, or null.
function field(bytes, name) {
  const key = new TextEncoder().encode(`"${name}":"`)
  outer: for (let i = 0; i + key.length <= bytes.length; i++) {
    for (let k = 0; k < key.length; k++) if (bytes[i + k] !== key[k]) continue outer
    const start = i + key.length
    for (let e = start; e < bytes.length; e++) if (bytes[e] === 34) return [start, e] // base64 holds no quotes or escapes
    return null
  }
  return null
}
const B64 = new Int8Array(256).fill(-1)
for (let i = 0; i < 64; i++) B64["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i
function b64bytes(bytes, from, to) {
  while (to > from && bytes[to - 1] === 61) to-- // '='
  const n = to - from
  if (n % 4 === 1) return null
  const out = new Uint8Array(((n * 3) / 4) | 0)
  let o = 0, acc = 0, bits = 0
  for (let i = from; i < to; i++) {
    const v = B64[bytes[i]]
    if (v < 0) return null
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255 }
  }
  return out
}

// OCR text is a model-independent sidecar: its own chunks (ocr/<ts>-<rand>) and
// compaction (/.seek-ocr), so a future embedding-model swap re-embeds vectors
// without throwing away recognized text. (`tx` is reserved: video transcripts.)
export function packText({ version = "", ids, txt }) {
  return new TextEncoder().encode(JSON.stringify({ kind: "ocr1", version, ids, txt }))
}
export function unpackText(bytes) {
  let j
  try { j = JSON.parse(new TextDecoder().decode(bytes)) } catch { return null }
  if (j?.kind !== "ocr1" || !Array.isArray(j.ids) || !Array.isArray(j.txt) || j.ids.length !== j.txt.length) return null
  return { version: j.version || "", ids: j.ids, txt: j.txt.map((t) => (typeof t === "string" ? t : "")) }
}

// Punctuation folds to spaces so stored text is pure space-separated word
// chars — exact token matching then works by space-padded containment.
export function normTxt(s) {
  return String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

// Literal-match ranking over OCR text: EXACT token hits ("rib" must never
// match "tribunal") + whole-phrase bonus. Tokens matching >20% of texts are
// dropped as non-informative — language-agnostic stop-words ("de" matches half
// the French OCR corpus and would drag random documents into visual queries).
// Returns Map(ordinal -> rank from 1) or null when nothing informative
// matches — callers then skip fusion entirely and keep the pure vector order.
export function textRanks(q, entries) {
  let toks = normTxt(q).split(" ").filter((t) => t.length >= 2)
  if (!toks.length) return null
  const all = []
  const df = new Float64Array(toks.length)
  for (const [at, t] of entries) {
    const hay = ` ${t} `
    all.push([at, hay])
    for (let i = 0; i < toks.length; i++) if (hay.includes(` ${toks[i]} `)) df[i]++
  }
  if (!all.length) return null
  toks = toks.filter((_, i) => df[i] > 0 && df[i] <= Math.max(8, all.length * 0.2)) // ≤8 hits = precise evidence at any corpus size
  if (!toks.length) return null
  const phrase = ` ${toks.join(" ")} `
  const scored = []
  for (const [at, hay] of all) {
    let s = 0
    for (const tk of toks) if (hay.includes(` ${tk} `)) s++
    if (!s) continue
    if (toks.length > 1 && hay.includes(phrase)) s += toks.length
    scored.push([at, s])
  }
  if (!scored.length) return null
  scored.sort((a, b) => b[1] - a[1])
  return new Map(scored.map(([at], i) => [at, i + 1]))
}

// Reciprocal Rank Fusion (K=60): incommensurable scores (cosine ~0.1, token
// counts) fuse via ranks alone — zero calibration, and a miss in either list
// costs nothing. This is fusion of independent evidence, NOT PRF-style
// feedback (measured and rejected, see the search comment).
export function rrfTopk(scores, ranks, k, K = 60) {
  const order = topk(scores, scores.length)
  if (!ranks?.size) return order.slice(0, k)
  const fused = new Float64Array(scores.length)
  order.forEach((p, r) => { fused[p] = 1 / (K + r + 1) })
  for (const [p, r] of ranks) if (p >= 0 && p < scores.length) fused[p] += 1 / (K + r)
  return topk(fused, k)
}

// A query's hits: the photos that fit it (QUERY_MIN, the model's own probability on the cosine) and those a literal
// text hit names (`ranks`, textRanks), fused by rank, best first, `k` at most. Nothing fits: nothing.
export function queryHits(scores, ranks, k) {
  const fits = (i) => 1 / (1 + Math.exp(-(LOGIT_SCALE * scores[i] + LOGIT_BIAS))) >= QUERY_MIN || !!ranks?.has(i)
  return rrfTopk(scores, ranks, scores.length).filter(fits).slice(0, k)
}

async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}
async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}

// ---- worker: model inference only — no keys, no store access ----

const IN_WORKER = typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope
if (IN_WORKER) {
  const gpu = !!self.navigator?.gpu
  let opt = { device: gpu ? "webgpu" : "wasm", dtype: "fp32" } // the vision tower only (text has its own split export): see VIS
  let shell = false // set by the main thread's init message: shells never take the GPU text path
  let lib = null
  let vision = null
  let split = null
  const status = (note) => self.postMessage({ status: note })
  // Cache reads fire one instant 100% event — showing "downloading 100%" for
  // them is what made cached loads look like re-downloads. Only report files
  // actually seen mid-flight.
  const progress = (what) => {
    let live = false
    return (p) => {
      if (p.status !== "progress" || p.total < 1e7) return
      const pct = Math.round((p.loaded / p.total) * 100)
      if (pct < 100) live = true
      if (live) status(`${what} ${pct}%`)
    }
  }
  // Model cache on OPFS: the Cache API silently rejects 300 MB bodies in
  // WKWebView, which re-downloaded the tower on every query. OPFS has no
  // per-entry cap and persists in the app container.
  const opfs = {
    async dir() { return (this._d ??= (async () => (await navigator.storage.getDirectory()).getDirectoryHandle("seek-models", { create: true }))()) },
    key(k) { return encodeURIComponent(String(k?.url ?? k)) },
    async match(k) {
      // NEVER getFile(): the WKWebView sandbox denies the read extension File
      // needs on OPFS entries (deny file-issue-extension), which silently
      // voided the cache on iOS. Sync-handle reads copy in-process instead.
      try {
        const fh = await (await this.dir()).getFileHandle(this.key(k))
        const h = await fh.createSyncAccessHandle()
        try {
          const buf = new Uint8Array(h.getSize())
          if (!buf.length) return undefined
          h.read(buf, { at: 0 })
          return new Response(buf)
        } finally { h.close() }
      } catch { return undefined }
    },
    async put(k, res) {
      const name = this.key(k)
      try {
        const fh = await (await this.dir()).getFileHandle(name, { create: true })
        if (fh.createWritable) {
          const w = await fh.createWritable()
          await res.body.pipeTo(w)
        } else { // Safari < 17.4: sync access handles only (worker-safe)
          const buf = await res.arrayBuffer()
          const h = await fh.createSyncAccessHandle()
          h.truncate(0); h.write(new Uint8Array(buf)); h.flush(); h.close()
        }
      } catch { try { (await this.dir()).removeEntry(name) } catch {} } // partial writes must not poison the cache
    },
  }
  const boot = async () => (lib ??= (async () => {
    const m = await import(TF)
    if (self.navigator?.storage?.getDirectory) {
      m.env.useBrowserCache = false
      m.env.useCustomCache = true
      m.env.customCache = opfs
    }
    return m
  })())
  const getVision = async () => {
    const { AutoProcessor, SiglipVisionModel } = await boot()
    vision ??= Promise.all([
      AutoProcessor.from_pretrained(MODEL),
      SiglipVisionModel.from_pretrained(MODEL, { ...opt, progress_callback: progress("downloading photo model") }),
    ]).catch((e) => { vision = null; throw e })
    return vision
  }
  // Text tower, split (tools/seek-export.py): the 256k-vocab embedding matrix
  // is a lookup table, not compute — it stays ON DISK (196 MB int8 in OPFS,
  // ~64 row reads = ~50 KB per query) and only the 12 encoder layers (86 MB
  // int8) enter ORT. The stock 283 MB tower peaked ~3x that in RAM and
  // jetsam-killed WKWebView on every phone query.
  const SPLIT = "https://pub-ea5c5853baac4740b97f5c0f92b575b3.r2.dev"
  const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.29.0/dist/ort.webgpu.min.mjs"
  const SEQ = 64
  // Sync handles are exclusive per file across the whole origin: EVERY
  // acquisition retries (another tab may hold it for a moment) and errors
  // carry the filename.
  const acquire = async (fh, name, tries = 40) => {
    for (let i = 0; ; i++) {
      try { return await fh.createSyncAccessHandle() }
      catch (e) { if (i >= tries) throw new Error(`${name}: ${e.message}`); await new Promise((r) => setTimeout(r, 250)) }
    }
  }
  // Streamed download straight into an OPFS sync handle (never buffers the
  // whole file); returns an OPEN handle. Cached runs skip the network.
  const fetchSplit = async (name, label) => {
    const dir = await opfs.dir()
    const key = opfs.key(`${SPLIT}/${name}`)
    let fh = null
    try { fh = await dir.getFileHandle(key) } catch {}
    if (fh) {
      const h = await acquire(fh, name)
      if (h.getSize() > 0) return h
      h.close()
    }
    const res = await fetch(`${SPLIT}/${name}`)
    if (!res.ok || !res.body) throw new Error(`${name}: ${res.status}`)
    const total = Number(res.headers.get("content-length")) || 0
    fh = await dir.getFileHandle(key, { create: true })
    const h = await acquire(fh, name)
    if (h.getSize() > 0) return h // another tab finished the download while we fetched
    try {
      h.truncate(0)
      let at = 0
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        h.write(value, { at })
        at += value.length
        if (total && label) status(`${label} ${Math.round((at / total) * 100)}%`)
      }
      h.flush()
      return h
    } catch (e) {
      h.close()
      try { dir.removeEntry(key) } catch {}
      throw e
    }
  }
  const loadEnc = async (name, label) => {
    const h = await fetchSplit(name, label)
    const buf = new Uint8Array(h.getSize())
    h.read(buf, { at: 0 })
    h.close()
    return buf
  }
  const getSplitText = async () => {
    split ??= (async () => {
      status("loading search engine") // transformers.js + tokenizer + onnxruntime: ~3 s cold, silent otherwise
      const { AutoTokenizer } = await boot()
      const tok = await AutoTokenizer.from_pretrained(MODEL)
      const ort = await import(ORT)
      ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.29.0/dist/"
      // Text encoder: fp16 on WebGPU (SDPA re-export, cos=1.0 vs f32) when the
      // main thread vouched this is NOT a shell — navigator.gpu also exists on
      // iPhones, where a 172 MB GPU graph is jetsam bait. int8 on wasm else.
      let sess = null
      if (gpu && !shell) {
        try {
          const enc = await loadEnc("seek-text-encoder-384-fp16.onnx", "downloading model")
          status("compiling model")
          sess = await ort.InferenceSession.create(enc.buffer, { executionProviders: ["webgpu"] })
        } catch { sess = null }
      }
      if (!sess) {
        const enc = await loadEnc("seek-text-encoder-384-b3.onnx", "downloading model")
        status("compiling model")
        sess = await ort.InferenceSession.create(enc.buffer, { executionProviders: ["wasm"], enableCpuMemArena: false })
      }
      const scH = await fetchSplit("tok-embed-scale-384.f32", "")
      const scRaw = new Uint8Array(scH.getSize())
      scH.read(scRaw, { at: 0 })
      scH.close()
      const scales = new Float32Array(scRaw.buffer)
      const rowsH = await fetchSplit("tok-embed-384.i8", "downloading vocabulary")
      rowsH.close() // NEVER hold the handle: sync handles lock per-origin — a held one blanks every other tab
      const rowsFh = await (await opfs.dir()).getFileHandle(opfs.key(`${SPLIT}/tok-embed-384.i8`))
      // Superseded artifacts linger in OPFS (stock 283 MB tower, pre-b3
      // static-batch encoder): reclaim them.
      opfs.dir().then(async (d) => { for await (const name of d.keys()) if (/text_model_int8|seek-text-encoder-384\.onnx$/.test(name)) d.removeEntry(name).catch(() => {}) }).catch(() => {})
      return { ort, tok, sess, scales, rowsFh }
    })().catch((e) => { split = null; throw e })
    return split
  }
  // All ensemble variants of one query in a SINGLE forward: batch-3 costs
  // ~1.3x one inference instead of 3x, and a superseded prefix wastes at most
  // one in-flight forward.
  const embedText = async (texts) => {
    const { ort, tok, sess, scales, rowsFh } = await getSplitText()
    const nq = texts.length
    const enc = tok(texts, { padding: "max_length", truncation: true, max_length: SEQ })
    const ids = Array.from(enc.input_ids.data, Number) // [nq * SEQ]
    // Open per query, close immediately: another tab may want the same file.
    const rows = await acquire(rowsFh, "tok-embed-384.i8")
    const data = new Float32Array(nq * SEQ * DIM)
    try {
      const rowBuf = new Uint8Array(DIM)
      const rowI8 = new Int8Array(rowBuf.buffer)
      for (let t = 0; t < nq * SEQ; t++) {
        rows.read(rowBuf, { at: ids[t] * DIM })
        const s = scales[ids[t]]
        for (let j = 0; j < DIM; j++) data[t * DIM + j] = rowI8[j] * s
      }
    } finally { rows.close() }
    const out = await sess.run({ embeds: new ort.Tensor("float32", data, [nq, SEQ, DIM]) })
    return Float32Array.from(out.vec.data) // [nq * DIM]
  }
  const toF32 = (t) => {
    try { t = t.to("float32") } catch {}
    return Float32Array.from(t.data)
  }
  const embed = async (msg) => {
    // Warm = vision only: text loads at the first query, and even then only
    // the 86 MB encoder enters RAM — the embedding matrix stays on disk.
    if (msg.op === "warm") { await getVision(); return null }
    if (msg.op === "warmText") {
      // Load tokenizer + encoder AND run a dummy forward at the real shape:
      // WebGPU compiles its pipelines on first run — paying the ~1 s shader
      // compile here, while the user reaches for the keyboard, is what turns
      // the first search from ~5 s into ~100 ms.
      const { ort, sess } = await getSplitText()
      status("warming up")
      await sess.run({ embeds: new ort.Tensor("float32", new Float32Array(3 * SEQ * DIM), [3, SEQ, DIM]) })
      return null
    }
    if (msg.op === "text") return embedText(msg.texts)
    if (msg.op === "words") { const b = await loadEnc(WORDS, "downloading words"); return b }
    // One decode, five views: full frame + quadrants, batched in one forward.
    // A card filling 15% of a selfie owns ~60% of one quadrant — findable.
    const { RawImage } = await boot()
    const [proc, model] = await getVision()
    const bmp = await createImageBitmap(new Blob([msg.bytes]))
    const hw = bmp.width / 2
    const hh = bmp.height / 2
    const views = [[0, 0, bmp.width, bmp.height], [0, 0, hw, hh], [hw, 0, hw, hh], [0, hh, hw, hh], [hw, hh, hw, hh]]
    const imgs = views.map(([x, y, w, h]) => {
      const c = new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)))
      const g = c.getContext("2d")
      g.drawImage(bmp, x, y, w, h, 0, 0, c.width, c.height)
      const d = g.getImageData(0, 0, c.width, c.height)
      return new RawImage(d.data, c.width, c.height, 4)
    })
    bmp.close()
    const inputs = await proc(imgs)
    return toF32((await model(inputs)).pooler_output) // [VECS * DIM]
  }
  // Strictly serial: a model load or inference never overlaps another —
  // concurrent sessions double the memory peak for zero throughput.
  let chain = Promise.resolve()
  self.onmessage = (e) => {
    if (e.data.op === "init") { shell = !!e.data.shell; return } // fire-and-forget, no reply
    chain = chain.then(async () => {
      try {
        let vec
        try { vec = await embed(e.data) } catch (err) {
          if (opt.device !== "webgpu" || e.data.op === "text") throw err
          opt = { device: "wasm", dtype: "fp32" } // webgpu init/infer failed once: cpu from here on
          vision = null
          vec = await embed(e.data)
        }
        if (vec) self.postMessage({ id: e.data.id, vec }, [vec.buffer])
        else self.postMessage({ id: e.data.id })
      } catch (err) {
        self.postMessage({ id: e.data.id, err: String(err?.message || err) })
      }
    })
  }
}

// ---- main: index + backfill + search ----

// An index in RAM: one Int8Array of rows (row r at r * DIM, a photo's `vpp` rows together), one Float32Array of
// scales, ids in row-group order, pos: id → group ordinal. The buffers grow by a quarter (1,024 groups at least) as
// they fill: ~4 KB per photo, no object per row — 30k photos are 115 MB and 30k Map entries, nothing else.
const store = (vpp) => ({ vpp, ids: [], flat: new Int8Array(0), scales: new Float32Array(0), pos: new Map(), version: "" })
let idx = store(VECS)
let loadP = null
let wordsP = null // the vocabulary, once read: the model's, not the account's — a lock leaves it
let worker = null
let seq = 0
const jobs = new Map()
let syncBusy = false
let ocr = new Map() // id -> normalized OCR text ("" = recognized, nothing readable)
let ocrVersion = ""

// One group (a photo's VECS rows, a moment's one) from a chunk's buffers at ordinal `i`, into the store.
function adoptInto(st, id, flat, scales, i) {
  const { vpp } = st
  let at = st.pos.get(id)
  if (at == null) {
    at = st.ids.length
    if ((at + 1) * vpp * DIM > st.flat.length) {
      const rows = (st.ids.length + Math.max(1024, st.ids.length >> 2)) * vpp
      const f = new Int8Array(rows * DIM); f.set(st.flat); st.flat = f
      const s = new Float32Array(rows); s.set(st.scales); st.scales = s
    }
    st.pos.set(id, at)
    st.ids.push(id)
  }
  st.flat.set(flat.subarray(i * vpp * DIM, (i + 1) * vpp * DIM), at * vpp * DIM)
  st.scales.set(scales.subarray(i * vpp, (i + 1) * vpp), at * vpp)
}
const adopt = (id, flat, scales, i) => adoptInto(idx, id, flat, scales, i)
// An empty store takes a chunk's buffers as its own (the folded copy, first): the deltas grow from there.
function seedInto(st, got) {
  if (st.ids.length) { got.ids.forEach((id, i) => adoptInto(st, id, got.flat, got.scales, i)); return }
  st.ids = got.ids.slice(); st.flat = got.flat; st.scales = got.scales; st.pos = new Map(got.ids.map((id, i) => [id, i]))
}
// The store's rows as a chunk's: what packIndex takes.
const chunkOf = (st) => ({ version: st.version, ids: st.ids, flat: st.flat.subarray(0, st.ids.length * st.vpp * DIM), scales: st.scales.subarray(0, st.ids.length * st.vpp) })
// A group's rows out of a store, for a query (a moment's row against the photos).
const rowOf = (st, at) => st.flat.subarray(at * st.vpp * DIM, (at * st.vpp + 1) * DIM)

function w() {
  if (!worker) {
    worker = new Worker(import.meta.url, { type: "module" })
    worker.postMessage({ op: "init", shell: seek.lean() })
    worker.onmessage = (e) => {
      if (e.data.status) {
        seek.state = e.data.status
        if (!/\d%$/.test(seek.state)) seek.note?.(`search model: ${seek.state}`) // phases, not every percent
        seek.onchange?.()
        return
      }
      const job = jobs.get(e.data.id)
      if (!job) return
      jobs.delete(e.data.id)
      e.data.err ? job.reject(new Error(e.data.err)) : job.resolve(e.data.vec)
    }
  }
  return worker
}

function embed(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    jobs.set(id, { resolve, reject })
    w().postMessage({ id, ...msg }, transfer)
  })
}

// The vector index is ~4 KB per photo (31 MB at 8k): keep the last folded copy in the
// OPFS (drive.sealed), namespaced by MK fingerprint like thumbs — a session pays the store once
// per device, then only the s/ delta. Disposable: truth stays /.seek + s/ chunks.
let savedVersion = ""
// A device's own copy is v2 under its own names: an older build of this page reads "/.seek" and "/.seek-frames" only.
const localIndex = () => drive.sealed("drv-seek")
async function saveLocal() {
  if (idx.version === savedVersion || !idx.ids.length) return
  savedVersion = idx.version
  const cache = await localIndex()
  cache?.put("/.seek2", await gzip(packIndex(chunkOf(idx), true))).then(() => cache.delete("/.seek")).catch(() => {})
}
// The store a load started with is the one it fills: `unload` between two awaits swaps `idx` for an empty one, and
// the rows in flight must land in the old, dropped store — not refill the page behind a closed search.
async function loadIndex() {
  const t = performance.now(), st = idx
  seek.note?.("search index: opening")
  const cache = await localIndex()
  const hit = cache && await cache.match("/.seek2")
  try {
    const got = unpackIndex(await gunzip(hit ?? new Uint8Array(await drive.get("/.seek"))))
    if (got) { seedInto(st, got); st.version = got.version }
    if (hit) savedVersion = st.version
  } catch {}
  await loadDelta(st)
  await loadOcr()
  if (st !== idx) return
  await saveLocal()
  try { localStorage.seekN = String(idx.ids.length) } catch {} // a lean session's Settings row between two searches
  seek.note?.(`search index: ${idx.ids.length} photos in ${((performance.now() - t) / 1000).toFixed(1)} s`)
}

// Fold s/ chunks newer than our version — called again on every sync kick, so a
// phone converges live on the index a desktop is building.
async function loadDelta(st = idx) {
  let keys = []
  try { keys = (await drive.ls("/s")).map((o) => o.path.slice(3)).filter((k) => k > st.version).sort() } catch {}
  for (const k of keys) {
    try {
      const got = unpackIndex(await gunzip(await drive.get(`/s/${k}`)))
      got?.ids.forEach((id, i) => adoptInto(st, id, got.flat, got.scales, i))
    } catch {}
    st.version = k
  }
  if (keys.length >= COMPACT_N && seek.builds() && st === idx) {
    drive.put("/.seek", await gzip(packIndex(chunkOf(idx)))).catch(() => {})
  }
}

// ---- the moments of a film: one vector per strip cell, keyed "<entry>#<cell>" ----
// These vectors are queries, never candidates: a moment is something to rank FROM, not a
// picture to land on. One global view each (768 bytes, no crops), their own chunks (f/) and
// folded copy (/.seek-frames), loaded the first time a film is opened — a library of photos
// never pays for them. Same tower, same space as the photos they are ranked against.
let fidx = store(1)
let framesP = null
let framesBusy = false
// A moment's row from a build (quantize8), as a one-row chunk.
const adoptFrame = (id, row, scale) => adoptInto(fidx, id, row, Float32Array.of(scale), 0)

async function loadFrames() {
  const cache = await localIndex()
  const hit = cache && await cache.match("/.seek-frames2")
  try {
    const got = unpackIndex(await gunzip(hit ?? new Uint8Array(await drive.get("/.seek-frames"))), 1)
    if (got) { got.ids.forEach((id, i) => adoptInto(fidx, id, got.flat, got.scales, i)); fidx.version = got.version }
  } catch {}
  await loadFrameDelta()
  await saveFrames()
}

async function saveFrames() {
  if (!fidx.ids.length) return
  const cache = await localIndex()
  cache?.put("/.seek-frames2", await gzip(packIndex(chunkOf(fidx), true))).then(() => cache.delete("/.seek-frames")).catch(() => {})
}

async function loadFrameDelta() {
  let keys = []
  try { keys = (await drive.ls("/f")).map((o) => o.path.slice(3)).filter((k) => k > fidx.version).sort() } catch {}
  for (const k of keys) {
    try {
      const got = unpackIndex(await gunzip(await drive.get(`/f/${k}`)), 1)
      got?.ids.forEach((id, i) => adoptInto(fidx, id, got.flat, got.scales, i))
    } catch {}
    fidx.version = k
  }
  if (keys.length >= COMPACT_N && seek.builds()) {
    drive.put("/.seek-frames", await gzip(packIndex(chunkOf(fidx)))).catch(() => {})
  }
}

async function loadOcr() {
  try {
    const got = unpackText(await gunzip(await drive.get("/.seek-ocr")))
    if (got) { got.ids.forEach((id, i) => ocr.set(id, normTxt(got.txt[i]))); ocrVersion = got.version } // normTxt: pre-punctuation-fold chunks stay matchable
  } catch {}
  await loadOcrDelta()
}

async function loadOcrDelta() {
  let keys = []
  try { keys = (await drive.ls("/ocr")).map((o) => o.path.slice(5)).filter((k) => k > ocrVersion).sort() } catch {}
  for (const k of keys) {
    try {
      const got = unpackText(await gunzip(await drive.get(`/ocr/${k}`)))
      got?.ids.forEach((id, i) => ocr.set(id, normTxt(got.txt[i])))
    } catch {}
    ocrVersion = k
  }
  if (keys.length >= COMPACT_N && seek.builds()) {
    drive.put("/.seek-ocr", await gzip(packText({ version: ocrVersion, ids: [...ocr.keys()], txt: [...ocr.values()] }))).catch(() => {})
  }
}

// ---- OCR engine: Tesseract in ITS OWN worker — a ~1 s recognition must never
// queue behind the strictly-serial model chain and stall a keystroke embed.
// fra+eng on 2x-upscaled 384px thumbs: catches printed text (cards, posters,
// scans); tiny body text would need originals and stays out of scope.
// Exact version, like TF and ORT: this import runs in the page, beside the master key.
const TESS = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js"
let tessP = null
function tess() {
  return (tessP ??= import(TESS).then((m) => (m.createWorker ?? m.default.createWorker)(["fra", "eng"])).catch((e) => { tessP = null; throw e }))
}
async function ocrThumb(bytes) {
  const w = await tess()
  const bmp = await createImageBitmap(new Blob([bytes]))
  const c = new OffscreenCanvas(bmp.width * 2, bmp.height * 2)
  const g = c.getContext("2d")
  g.drawImage(bmp, 0, 0, c.width, c.height)
  bmp.close()
  const { data } = await w.recognize(await c.convertToBlob({ type: "image/png" }))
  if ((data.confidence || 0) < 30) return ""
  const words = (data.text || "").split(/\s+/).filter((t) => t.length >= 2 && /[\p{L}\p{N}]{2}/u.test(t))
  return normTxt(words.join(" ")).slice(0, 500)
}

// The literal text of every indexed picture: what was read off it (OCR), and what the caller knows it says
// (`texts`: [id, text] — a Takeout's caption, its people). Normalized here; OCR is stored that way.
function* textEntries(texts) {
  for (const [id, t] of ocr) {
    if (!t) continue
    const at = idx.pos.get(id)
    if (at != null) yield [at, t]
  }
  if (texts) for (const [id, t] of texts) { const at = idx.pos.get(id); if (at != null) yield [at, normTxt(t)] }
}

// Latest-wins query embedding: slow typing fires one search per keystroke, and
// each text inference costs seconds on wasm — embedding every prefix serially
// piles minutes of work and OOMs phones. Superseded prefixes are skipped
// before they ever run; embedded query sets are cached for backspace/retype.
//
// Ensembling: raw query + caption templates, all normalized, scores max-fused.
// SigLIP is trained on captions — "a photo of X" reaches images a bare noun
// misses, and the raw query keeps precise phrasings sharp.
const TEMPLATES = [(q) => q, (q) => `a photo of ${q}`, (q) => `une photo avec ${q}`]
const qCache = new Map()
let qChain = Promise.resolve()
let qLatest = ""
function norm(v) {
  let n = 0
  for (let j = 0; j < DIM; j++) n += v[j] * v[j]
  n = Math.sqrt(n) || 1
  const out = new Float32Array(DIM)
  for (let j = 0; j < DIM; j++) out[j] = v[j] / n
  return out
}
async function embedQuery(q) {
  qLatest = q
  if (!qCache.has(q)) {
    const run = qChain.then(async () => {
      if (qLatest !== q || qCache.has(q)) return // superseded while queued: never embed
      const flat = await embed({ op: "text", texts: TEMPLATES.map((t) => t(q)) })
      const vecs = TEMPLATES.map((_, i) => norm(flat.subarray(i * DIM, (i + 1) * DIM)))
      qCache.set(q, vecs)
      if (qCache.size > 64) qCache.delete(qCache.keys().next().value)
    })
    qChain = run.catch(() => {})
    await run
  }
  return qCache.get(q) ?? null
}
// PRF was measured and REJECTED: median rank improved but tail exploded
// ("rib": 33 -> 4362 of 8047) — when the initial top-20 is off-target it locks
// in the wrong cluster. Templates + crops alone: mean rank 11.8 on the bench.

export const seek = {
  state: "",
  onchange: null,
  enabled() { try { return localStorage.seek === "1" } catch { return false } },
  // The flag only. Downloads are `sync`'s job, in the order that gives a first result soonest.
  enable() { try { localStorage.seek = "1" } catch {} },
  // Paused: the index stays, searches run on what is there, no GPU work until resumed (this device, this session and the next).
  paused() { try { return localStorage.seekPaused === "1" } catch { return false } },
  pause(on) { try { on ? (localStorage.seekPaused = "1") : localStorage.removeItem("seekPaused") } catch {} this.onchange?.() },
  // One RAM class: the shells and a phone's browser. Both consume the index and warm the text tower
  // at search open only — the desktop pipeline (GPU text graph, vision tower + thumb decode loop)
  // jetsams a phone's tab.
  lean() { return !!drive.nativeKind() || /iPhone|iPad|Android/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform)) },
  // Who builds: a desktop page of its own. Framed on past.app (the site's demo, the deck) it must never run the
  // vision tower on a visitor's machine — it searches the index other devices built.
  builds() { return !this.lean() && parent === window },
  // Text tower (encoder + embedding table) into the worker, after the index — the two peaks never add up; a dummy
  // forward pays WebGPU's ~1 s shader compile now, so the first typed query answers in ~100 ms.
  // Shells call it when the search bar opens; desktops from `sync`, ahead of any query.
  warmText() {
    return (this._textP ??= this.load().catch(() => {}).then(() => embed({ op: "warmText" }))
      .then(() => { this._textWarm = true; this.state = idx.ids.length ? `${idx.ids.length} indexed` : ""; this.onchange?.() })
      .catch(() => { this._textP = null }))
  },
  // A lean session's search closed: nothing of the index, the moments or the tower stays in the page. The next
  // search open reads the device's own copy again (`/.seek2`, one gunzip).
  unload() {
    worker?.terminate(); worker = null; jobs.clear()
    idx = store(VECS); fidx = store(1); framesP = null; loadP = null; savedVersion = ""; qCache.clear()
    this._textP = null; this._textWarm = false
  },
  count() { return idx.ids.length },
  known() { return idx.ids.length || Number(localStorage.seekN) || 0 }, // loaded, else the count of the last load (a lean session between two searches)
  text(id) { return ocr.get(id) }, // what was read off a photo: "" when nothing readable, undefined when not read yet
  warm() { return !!this._textP && this._textWarm }, // the text tower in RAM: a query answers without a load
  // What is on this device's disk, for Settings: the text tower (encoder + vocabulary) answers every query; the
  // vision model only a building session needs. Names as OPFS holds them (the worker's `opfs.key`).
  async installed() {
    const names = new Set()
    try { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("seek-models"); for await (const n of d.keys()) names.add(decodeURIComponent(n)) } catch {}
    const has = (re) => [...names].some((n) => re.test(n))
    return { text: has(/seek-text-encoder-384-(fp16|b3)\.onnx$/), vocab: has(/tok-embed-384\.i8$/), vision: has(/vision_model.*\.onnx$/) }
  },
  has(id) { return idx.pos.has(id) },
  load() { return (loadP ??= loadIndex()) },

  // null = superseded by a newer query: the caller drops the result. Checked
  // BOTH before and after the embed — an in-flight forward (~28 ms) cannot be
  // aborted, but its 62 ms main-thread scan can and must be skipped. A query
  // superseded DURING the scan itself still finishes it (accepted: one scan).
  // Returns the ids that fit (QUERY_MIN), best first, `k` at most; a literal hit in what a picture says stays in.
  async search(q, texts, k = QUERY_MAX) {
    const loading = this.load() // index bytes and engine JS side by side, not one after the other
    const vecs = await embedQuery(q)
    await loading
    if (!idx.ids.length) return []
    this.state = `${idx.ids.length} indexed`
    if (!vecs || qLatest !== q) return null
    const { flat, scales } = chunkOf(idx) // the rows in use: the buffers run past them
    const scores = floatScoresMulti(vecs, flat, scales, VECS)
    // Text fusion: reciprocal-rank blend of the vector ranking with literal hits in what the picture says — "Vitale"
    // printed on the card, "CIMMYT" in its caption. Evidence, never a filter: a caption word that is also a thing to
    // see ("forest") lifts its picture and leaves the model's forests in. Queries with no text hit keep the pure
    // vector order.
    return queryHits(scores, textRanks(q, textEntries(texts)), k).map((i) => idx.ids[i])
  },

  similar(id, k = 12) {
    const at = idx.pos.get(id)
    if (at == null) return []
    const { flat, scales } = chunkOf(idx)
    return topk(similarScores(at, flat, scales, VECS), k, at).map((i) => idx.ids[i])
  },

  // The words one indexed picture looks like, from the vocabulary shipped beside the model (seek-words.py): one
  // scan, no model; the words come in once per device (4.8 MB, the worker's OPFS). Empty when nothing fits.
  words() { return (wordsP ??= embed({ op: "words" }).then((b) => unpackIndex(b, WORDS_VPP) ?? Promise.reject(new Error("words: bad file"))).catch((e) => { wordsP = null; throw e })) },
  async tags(id, k = 5) {
    const at = idx.pos.get(id)
    if (at == null) return []
    const words = await this.words()
    const r = at * VECS
    return wordScores(idx.flat.subarray(r * DIM, (r + 1) * DIM), idx.scales[r], words, TAG_MIN, k)
  },

  // Look-alikes of one picture rather than of one entry: a video frame is a subject of its own,
  // and a clip that changes scene has as many subjects as sections. The bytes go through the same
  // vision tower as an indexed photo, so the vectors live in one space and compare as usual.
  // Global view against global view, like photo-to-photo: whole-image likeness, and a fifth of
  // the scan — this one runs while a video plays, next to the reads that feed it.
  // A building session's call (the viewer gates it like sync): the tower is a gigabyte in the page, and a
  // phone's WebContent playing a film has no such room — its look-alikes come from the moments a desktop indexed.
  async like(bytes, k = 12) {
    await this.load()
    if (!idx.ids.length) return []
    const vec = await embed({ op: "image", bytes: bytes.buffer }, [bytes.buffer])
    const { flat, scales } = chunkOf(idx)
    return topk(floatScoresMulti([vec.subarray(0, DIM)], flat, scales, VECS, 1), k).map((i) => idx.ids[i])
  },

  // The moments of the films, once per device. Loaded only when a film is opened or indexed.
  frames() { return (framesP ??= loadFrames()) },

  // Look-alikes of one moment of a film, from the vector embedded when its strip was minted:
  // a scan, no forward pass, nothing to download. null when that moment was never indexed —
  // the caller can still embed the picture on screen.
  frameLike(id, i, k = 12) {
    const at = fidx.pos.get(`${id}#${i}`)
    if (at == null || !idx.ids.length) return null
    const { flat, scales } = chunkOf(idx)
    return topk(likeScores(rowOf(fidx, at), fidx.scales[at], flat, scales, VECS), k).map((x) => idx.ids[x])
  },

  hasFrames(id) { return fidx.pos.has(`${id}#0`) },

  // A give link carries the index of what it gives (drive.share `parts`, apps/transfer.js): these ids' photo rows,
  // film moments and read text, in this module's own chunk formats, sealed under the link's key. The taker keeps
  // them as chunks of its own (`take`) — ids travel unchanged — and embeds none of those photos again.
  async give(put, ids) {
    await this.load()
    await Promise.all([loadDelta(), loadOcrDelta(), this.frames().then(loadFrameDelta)])
    const keep = new Set(ids)
    const pick = (st, test) => { // the groups whose id passes, as one chunk
      const at = st.ids.flatMap((id, i) => (test(id) ? [i] : [])), g = st.vpp * DIM
      const flat = new Int8Array(at.length * g), scales = new Float32Array(at.length * st.vpp)
      at.forEach((i, j) => { flat.set(st.flat.subarray(i * g, (i + 1) * g), j * g); scales.set(st.scales.subarray(i * st.vpp, (i + 1) * st.vpp), j * st.vpp) })
      return { ids: at.map((i) => st.ids[i]), flat, scales }
    }
    const rows = pick(idx, (id) => keep.has(id))
    if (rows.ids.length) await put("s", await gzip(packIndex(rows)))
    const moments = pick(fidx, (id) => keep.has(id.slice(0, id.indexOf("#"))))
    if (moments.ids.length) await put("f", await gzip(packIndex(moments)))
    const read = [...ocr].filter(([id]) => keep.has(id))
    if (read.length) await put("ocr", await gzip(packText({ ids: read.map(([id]) => id), txt: read.map(([, t]) => t) })))
  },
  // What a give link carried, into this drive: each part read against its format and written as one chunk, so the
  // next load folds it in like any other device's. A part that does not parse (another model's rows) is left.
  async take(reader) {
    for (const [part, unpack, pack] of [["s", (b) => unpackIndex(b, VECS), packIndex], ["f", (b) => unpackIndex(b, 1), packIndex], ["ocr", unpackText, packText]]) {
      const got = reader.link.parts.includes(part) && unpack(await gunzip(await reader.part(part)))
      if (got) await drive.put(`/${part}/${Date.now()}-${drive.randId().slice(0, 6)}`, await gzip(pack(got)))
    }
  },

  // Embed the strip cells of every film that has none. Same pass rhythm as the photo backfill:
  // desktop only, while the tab is up front, one film at a time — minting a strip decodes
  // keyframes, and that is the expensive half.
  async syncFrames(list, getCells) {
    if (!drive.mk || framesBusy || !this.builds() || !this.enabled()) return
    framesBusy = true
    try {
      await this.load()
      await this.frames()
      if (!idx.ids.length) return
      let staged = []
      const flush = async () => {
        if (!staged.length) return
        const chunk = staged
        staged = []
        const key = `${Date.now()}-${drive.randId().slice(0, 6)}`
        await drive.put(`/f/${key}`, await gzip(packIndex({ ids: chunk.map((c) => c.id), rows: chunk.map((c) => c.row), scales: chunk.map((c) => c.s) })))
        fidx.version = fidx.version > key ? fidx.version : key
      }
      let errs = 0
      let done = 0
      const todo = list.filter((p) => !fidx.pos.has(`${p.id}#0`))
      for (const p of todo) {
        // A strip costs sixteen hardware decodes; a viewer open needs that same decoder for the
        // picture it is playing. Same rule as the thumb backfill: never behind an open lightbox.
        if (!drive.mk || document.hidden || this.paused() || document.querySelector(".lightbox")) break
        try {
          const cells = await getCells(p.id)
          if (!cells?.length) continue
          for (let i = 0; i < cells.length; i++) {
            const vec = await embed({ op: "image", bytes: cells[i].buffer }, [cells[i].buffer])
            const g = quantize8(vec.subarray(0, DIM))
            adoptFrame(`${p.id}#${i}`, g.row, g.s)
            staged.push({ id: `${p.id}#${i}`, row: g.row, s: g.s })
          }
          this.state = `indexing filmstrips ${++done}/${todo.length}`
          this.onchange?.()
        } catch { if (++errs > 20) break }
        if (staged.length >= FLUSH_N) await flush().catch(() => {})
        await new Promise((r) => setTimeout(r, 200)) // the decoder breathes between films
      }
      await flush().catch(() => {})
    } finally { framesBusy = false; saveFrames().catch(() => {}) }
  },

  // Latency probe: ms spent per stage of the last search path.
  async bench(q) {
    await this.load()
    let t = performance.now()
    const vecs = await embedQuery(q + " ")
    const embedMs = performance.now() - t
    t = performance.now()
    const { flat, scales } = chunkOf(idx)
    const scores = floatScoresMulti(vecs, flat, scales, VECS)
    const scanMs = performance.now() - t
    t = performance.now()
    topk(scores, 60)
    return { embedMs: Math.round(embedMs), scanMs: Math.round(scanMs), topkMs: Math.round(performance.now() - t) }
  },

  // Backfill: embed every photo the index misses, from decrypted grid thumbs
  // (already 384px). getThumb returns null when the thumb isn't minted yet:
  // skip — backfillThumbs creates it, a later sync picks it up. Never pull
  // originals here: a fresh 8k-photo drive would mean the whole store.
  // Chunks flush every FLUSH_N so progress survives a crash or a tab close.
  async sync(list, getThumb) {
    if (!drive.mk || syncBusy) return
    syncBusy = true
    try {
      // Lean sessions (shells, phone browsers) consume the index, they never build it in the page: one phone
      // process cannot hold the vision tower + thumb decode loop and survive jetsam — nor pay the index on every
      // kick: it comes in when the search bar opens or a picture asks for its look-alikes, and goes when the search
      // closes (photos.js). The iOS shell builds natively instead (ios/Drive/Index.swift, on the charger); elsewhere
      // a desktop session embeds.
      if (!this.builds()) {
        const n = this.known()
        this.state = n ? `${n} indexed` : ""
        this.onchange?.()
        return
      }
      await this.load()
      await loadDelta()
      await loadOcrDelta()
      // Opt-in is account-wide evidence, not a per-device flag: chunks in the
      // store mean some device enabled search. Adopt — a desktop that never
      // clicked the palette command still builds the index a phone waits on.
      if (!this.enabled()) {
        if (!idx.ids.length) return
        this.enable()
      }
      const todo = list.filter((p) => !idx.pos.has(p.id))
      if (this.paused()) {
        this.state = todo.length ? `${idx.ids.length} indexed · ${todo.length} pending · paused` : (idx.ids.length ? `${idx.ids.length} indexed` : "")
        this.onchange?.()
        return
      }
      // One download at a time, in the order that gives the first result soonest. The index is
      // loaded above: tapping a photo for look-alikes already works. With vectors to search, the
      // text tower comes next (typed queries), and the vision tower only if photos are left to
      // embed. On an empty index the vision tower goes first — nothing to search until it has run.
      const textFirst = idx.ids.length > 0
      if (textFirst) await this.warmText()
      let staged = []
      const flush = async () => {
        if (!staged.length) return
        const chunk = staged
        staged = []
        const key = `${Date.now()}-${drive.randId().slice(0, 6)}`
        await drive.put(`/s/${key}`, await gzip(packIndex({ ids: chunk.map((c) => c.id), rows: chunk.flatMap((c) => c.rows), scales: chunk.flatMap((c) => c.scales) })))
        idx.version = idx.version > key ? idx.version : key
      }
      let n = 0
      let errs = 0
      let skipped = 0
      // The store round-trip dominates (~100 ms vs ~30 ms of GPU): keep a few
      // thumb fetches in flight ahead of the embedder — ~4x the throughput.
      const PREFETCH = 6
      const inflight = new Map()
      const prime = (i) => {
        if (i < todo.length && !inflight.has(i)) inflight.set(i, getThumb(todo[i].id).catch(() => undefined))
      }
      for (let i = 0; i < todo.length; i++) {
        if (!drive.mk || document.hidden || this.paused()) break
        for (let j = i; j < i + PREFETCH; j++) prime(j)
        const bytes = await inflight.get(i)
        inflight.delete(i)
        try {
          if (!bytes) { skipped++; continue }
          const vec = await embed({ op: "image", bytes: bytes.buffer }, [bytes.buffer])
          const group = []
          for (let v = 0; v < VECS; v++) group.push(quantize8(vec.subarray(v * DIM, (v + 1) * DIM)))
          const rows = new Int8Array(VECS * DIM); group.forEach((g, v) => rows.set(g.row, v * DIM))
          adopt(todo[i].id, rows, Float32Array.from(group, (g) => g.s), 0)
          staged.push({ id: todo[i].id, rows: group.map((g) => g.row), scales: group.map((g) => g.s) })
          this.state = `indexing ${++n}/${todo.length}`
          this.onchange?.()
        } catch { if (++errs > 20) break }
        if (staged.length >= FLUSH_N) await flush().catch(() => {})
      }
      await flush().catch(() => {})
      if (!textFirst && idx.ids.length) this.warmText()
      // ---- OCR pass: photos with vectors but no recognized text yet ----
      let ostaged = []
      const oflush = async () => {
        if (!ostaged.length) return
        const chunk = ostaged
        ostaged = []
        const key = `${Date.now()}-${drive.randId().slice(0, 6)}`
        await drive.put(`/ocr/${key}`, await gzip(packText({ ids: chunk.map((c) => c.id), txt: chunk.map((c) => c.txt) })))
        ocrVersion = ocrVersion > key ? ocrVersion : key
      }
      const otodo = list.filter((p) => idx.pos.has(p.id) && !ocr.has(p.id))
      let on = 0
      for (let i = 0; i < otodo.length; i++) {
        if (!drive.mk || document.hidden || this.paused()) break
        for (let j = i; j < i + PREFETCH && j < otodo.length; j++) if (!inflight.has(`o${j}`)) inflight.set(`o${j}`, getThumb(otodo[j].id).catch(() => undefined))
        const bytes = await inflight.get(`o${i}`)
        inflight.delete(`o${i}`)
        try {
          if (!bytes) continue
          const txt = await ocrThumb(bytes)
          ocr.set(otodo[i].id, txt)
          ostaged.push({ id: otodo[i].id, txt })
          this.state = `reading text ${++on}/${otodo.length}`
          this.onchange?.()
        } catch { if (++errs > 20) break }
        if (ostaged.length >= 64) await oflush().catch(() => {})
      }
      await oflush().catch(() => {})
      // All read: release Tesseract (~50 MB) until new photos arrive.
      if (tessP && on && !list.some((p) => idx.pos.has(p.id) && !ocr.has(p.id))) { tess().then((tw) => tw.terminate()).catch(() => {}); tessP = null }
      this.state = skipped
        ? `${idx.ids.length} indexed · ${skipped} waiting for thumbs`
        : idx.ids.length ? `${idx.ids.length} indexed` : ""
      this.onchange?.()
    } finally { syncBusy = false; saveLocal().catch(() => {}) }
  },
}

// Index is account state: drop it with the session (same doctrine as driveIndex).
if (!IN_WORKER && typeof window !== "undefined") {
  window.addEventListener("drive-lock", () => {
    idx = store(VECS)
    fidx = store(1)
    framesP = null
    ocr = new Map()
    ocrVersion = ""
    loadP = null
    savedVersion = ""
  })
}
