#!/usr/bin/env python3
"""Seek: SigLIP photos/vidéos + EmbeddingGemma documents — index et recherche unifiés."""

from __future__ import annotations

import argparse
import base64
import io
import json
import sys
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import numpy as np
from PIL import Image

EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
MODEL_ID = "google/siglip-base-patch16-224"
THUMB = 256
BATCH = 32
DEFAULT_QUERIES = [
    "dog sitting in grass under a trampoline",
    "yellow and black toolbox with screwdrivers",
    "beach and sea",
    "snow",
    "food on a plate",
    "car on a road",
    "bicycle",
    "sunset",
    "cat",
    "swimming pool",
    "concert or festival crowd",
    "baby",
]

PAGE = """<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Seek</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #efece6; --fg: #1a1916; --muted: #6b6560; --tile: #ddd6cc; --line: #ddd6cc; --hit: rgba(26,25,22,.06);
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0c0c0b; --fg: #f3f1ec; --muted: #8a847c; --tile: #1c1b19; --line: #3a3632; --hit: rgba(243,241,236,.08); }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--fg);
    font: 15px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  header { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 20px 20px 12px; }
  h1 { font-size: 22px; font-weight: 650; letter-spacing: -0.04em; margin: 0 0 4px; }
  .sub { color: var(--muted); font-size: 12px; margin-bottom: 12px; }
  .bar { display: flex; gap: 8px; }
  input[type=search] {
    flex: 1; height: 44px; border: 0; border-bottom: 1px solid var(--line);
    background: transparent; color: inherit; font: inherit; outline: none;
  }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
  .chips button {
    border: 0; background: var(--hit); color: inherit; border-radius: 999px;
    padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer;
  }
  h2.sec { font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); margin: 14px 20px 0; }
  #docs { display: flex; flex-direction: column; gap: 2px; padding: 8px 20px 0; }
  #docs a { padding: 8px 10px; border-radius: 6px; background: var(--hit); display: block; }
  #docs .name { font-weight: 600; font-size: 13px; }
  #docs .prev { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #vids { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 6px; padding: 8px 20px 0; }
  #grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 6px; padding: 8px 20px 40px; }
  figure { margin: 0; background: var(--tile); border-radius: 6px; overflow: hidden; cursor: pointer; }
  img { display: block; width: 100%; height: 140px; object-fit: cover; }
  figcaption { font-size: 10px; color: var(--muted); padding: 6px 8px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  a { color: inherit; text-decoration: none; }
  #empty { color: var(--muted); padding: 48px 20px; text-align: center; }
  body.drag { outline: 2px dashed var(--muted); outline-offset: -8px; }
</style>
</head>
<body>
<header>
  <h1>Seek</h1>
  <div class="sub">__SUB__ · clic = similaires · ⌘-clic = original</div>
  <div class="bar"><input id="q" type="search" placeholder="chien, plage, vélo…" autofocus autocomplete="off"/></div>
  <div class="chips">
    <button type="button">dog</button>
    <button type="button">beach</button>
    <button type="button">snow</button>
    <button type="button">cat</button>
    <button type="button">bicycle</button>
    <button type="button">sunset</button>
    <button type="button">food</button>
    <button type="button">concert</button>
    <button type="button">baby</button>
    <button type="button">facture</button>
    <button type="button">cuillère</button>
  </div>
</header>
<div id="empty">tape ou dépose une photo</div>
<h2 class="sec" id="hdocs" hidden>documents</h2><div id="docs"></div>
<h2 class="sec" id="hvids" hidden>vidéos</h2><div id="vids"></div>
<h2 class="sec" id="hgrid" hidden>photos</h2><div id="grid"></div>
<script>
const q = document.getElementById("q");
const grid = document.getElementById("grid");
const vids = document.getElementById("vids");
const docs = document.getElementById("docs");
const empty = document.getElementById("empty");
let t = 0, seq = 0;

function esc(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
}
function mmss(t) { t = Math.round(t); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; }
function show(id, on) { document.getElementById(id).hidden = !on; }
function render(d) {
  const ph = d.hits || [], vv = d.videos || [], dd = d.docs || [];
  empty.style.display = (ph.length + vv.length + dd.length) ? "none" : "block";
  docs.innerHTML = dd.map(h =>
    `<a href="/do/${h.i}" target="_blank">
      <div class="name">${esc(h.name)} <span style="color:var(--muted);font-weight:400">${h.score.toFixed(3)}</span></div>
      <div class="prev">${esc(h.preview)}</div>
    </a>`
  ).join("");
  show("hdocs", dd.length);
  vids.innerHTML = vv.map(h =>
    `<a href="/v/${h.i}" data-v="${h.i}" data-name="${esc(h.name)} @${mmss(h.t)}"><figure>
      <img src="/vt/${h.i}" alt="" loading="lazy">
      <figcaption>${h.score.toFixed(3)} · ${esc(h.name)} @${mmss(h.t)}</figcaption>
    </figure></a>`
  ).join("");
  show("hvids", vv.length);
  grid.innerHTML = ph.map(h =>
    `<a href="/o/${h.i}" data-i="${h.i}" data-name="${esc(h.year + "/" + h.name)}"><figure>
      <img src="/t/${h.i}" alt="" loading="lazy">
      <figcaption>${h.score.toFixed(3)} · ${esc(h.year)}/${esc(h.name)}</figcaption>
    </figure></a>`
  ).join("");
  show("hgrid", ph.length);
}

async function run(url, opt) {
  const id = ++seq;
  const r = await fetch(url, opt);
  const data = await r.json();
  if (id !== seq) return;
  empty.textContent = ((data.hits || []).length + (data.videos || []).length + (data.docs || []).length) ? "" : "rien";
  render(data);
}

function searchText(s) {
  s = s.trim();
  if (!s) { render({}); empty.textContent = "tape ou dépose une photo"; empty.style.display = "block"; return; }
  run("/search?k=48&q=" + encodeURIComponent(s));
}

q.addEventListener("input", () => {
  clearTimeout(t);
  t = setTimeout(() => searchText(q.value), 250);
});
q.addEventListener("keydown", e => { if (e.key === "Enter") { clearTimeout(t); searchText(q.value); } });
document.querySelectorAll(".chips button").forEach(b => b.addEventListener("click", () => {
  q.value = b.textContent;
  searchText(q.value);
}));
function searchImage(file) {
  q.value = file.name;
  run("/search?k=48", { method: "POST", body: file });
}
vids.addEventListener("click", e => {
  const a = e.target.closest("a[data-v]");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  clearTimeout(t);
  q.value = a.dataset.name;
  run("/search?k=48&vlike=" + a.dataset.v);
});
grid.addEventListener("click", e => {
  const a = e.target.closest("a[data-i]");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  clearTimeout(t);
  q.value = a.dataset.name;
  run("/search?k=48&like=" + a.dataset.i);
});
["dragenter","dragover"].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); document.body.classList.add("drag"); }));
["dragleave","drop"].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); document.body.classList.remove("drag"); }));
document.addEventListener("drop", e => { const f = e.dataTransfer.files[0]; if (f) searchImage(f); });
document.addEventListener("paste", e => { const f = [...(e.clipboardData?.files || [])][0]; if (f) searchImage(f); });
</script>
</body>
</html>
"""


def list_photos(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in EXTS)


def load_thumb(path: Path) -> Image.Image:
    im = Image.open(path)
    if getattr(im, "is_animated", False):
        im.seek(0)
    im = im.convert("RGB")
    im.thumbnail((THUMB, THUMB))
    return im


def device_of(torch):
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def load_model():
    import torch
    from transformers import AutoModel, AutoProcessor

    device = device_of(torch)
    print(f"model {MODEL_ID} on {device}", flush=True)
    processor = AutoProcessor.from_pretrained(MODEL_ID)
    model = AutoModel.from_pretrained(MODEL_ID).to(device).eval()
    return torch, processor, model, device


def _as_vec(torch, out):
    feats = out.pooler_output if hasattr(out, "pooler_output") else out
    return feats / feats.norm(dim=-1, keepdim=True)


def embed_images(torch, processor, model, device, images: list[Image.Image]) -> np.ndarray:
    if not images:
        return np.zeros((0, 0), dtype=np.float32)
    with torch.no_grad():
        inputs = processor(images=images, return_tensors="pt")
        inputs = {k: v.to(device) for k, v in inputs.items()}
        feats = _as_vec(torch, model.get_image_features(**inputs))
        return feats.cpu().numpy().astype(np.float32)


def embed_text(torch, processor, model, device, text: str) -> np.ndarray:
    with torch.no_grad():
        inputs = processor(text=[text], return_tensors="pt", padding="max_length")
        inputs = {k: v.to(device) for k, v in inputs.items() if hasattr(v, "to")}
        feats = _as_vec(torch, model.get_text_features(**inputs))
        return feats.cpu().numpy().astype(np.float32)


def cache_paths(cache: Path) -> tuple[Path, Path]:
    cache.mkdir(parents=True, exist_ok=True)
    return cache / "index.npz", cache / "meta.json"


def load_index(cache: Path) -> dict | None:
    npz_path, meta_path = cache_paths(cache)
    if not npz_path.exists() or not meta_path.exists():
        return None
    meta = json.loads(meta_path.read_text())
    if meta.get("model") != MODEL_ID:
        return None
    data = np.load(npz_path, allow_pickle=True)
    return {
        "paths": [Path(p) for p in data["paths"].tolist()],
        "mtimes": data["mtimes"],
        "feats": data["feats"],
    }


def save_index(cache: Path, paths: list[Path], mtimes: np.ndarray, feats: np.ndarray) -> None:
    npz_path, meta_path = cache_paths(cache)
    np.savez_compressed(
        npz_path,
        paths=np.array([str(p) for p in paths], dtype=object),
        mtimes=mtimes,
        feats=feats,
    )
    meta_path.write_text(json.dumps({"model": MODEL_ID, "n": len(paths), "dim": int(feats.shape[1])}))


def build_index(root: Path, cache: Path) -> dict:
    photos = list_photos(root)
    print(f"{len(photos)} photos under {root}", flush=True)
    prev = load_index(cache) or {"paths": [], "mtimes": np.zeros(0), "feats": np.zeros((0, 0), np.float32)}
    old = {str(p): (float(m), i) for i, (p, m) in enumerate(zip(prev["paths"], prev["mtimes"]))}
    reuse_idx = []
    todo = []
    mtimes = []
    for p in photos:
        st = p.stat()
        mtimes.append(st.st_mtime)
        hit = old.get(str(p))
        if hit and hit[0] == st.st_mtime:
            reuse_idx.append(hit[1])
        else:
            reuse_idx.append(None)
            todo.append(p)
    print(f"cached {len(photos) - len(todo)}, to embed {len(todo)}", flush=True)

    new_feats = {}
    if todo:
        torch, processor, model, device = load_model()
        dim = None
        t0 = time.time()
        for i in range(0, len(todo), BATCH):
            chunk = todo[i : i + BATCH]
            images, ok = [], []
            for p in chunk:
                try:
                    images.append(load_thumb(p))
                    ok.append(p)
                except Exception as e:
                    print(f"skip {p}: {e}", flush=True)
            if not images:
                continue
            feats = embed_images(torch, processor, model, device, images)
            dim = feats.shape[1]
            for p, f in zip(ok, feats):
                new_feats[str(p)] = f
            done = min(i + BATCH, len(todo))
            rate = done / max(time.time() - t0, 1e-6)
            print(f"  {done}/{len(todo)}  {rate:.1f}/s", flush=True)
    else:
        dim = int(prev["feats"].shape[1]) if prev["feats"].size else 0

    if dim == 0:
        raise SystemExit("no embeddings")

    out_paths, out_m, rows = [], [], []
    for p, m, old_i in zip(photos, mtimes, reuse_idx):
        if str(p) in new_feats:
            feat = new_feats[str(p)]
        elif old_i is not None:
            feat = prev["feats"][old_i]
        else:
            continue
        out_paths.append(p)
        out_m.append(m)
        rows.append(feat)
    feats = np.stack(rows).astype(np.float32)
    save_index(cache, out_paths, np.array(out_m, dtype=np.float64), feats)
    print(f"index {len(out_paths)} × {feats.shape[1]}", flush=True)
    return {"paths": out_paths, "mtimes": np.array(out_m), "feats": feats}


def search(index: dict, query: np.ndarray, k: int) -> list[tuple[int, Path, float]]:
    scores = index["feats"] @ query.ravel()
    k = min(k, scores.shape[0])
    ids = np.argpartition(-scores, kth=k - 1)[:k]
    ids = ids[np.argsort(-scores[ids])]
    return [(int(i), index["paths"][int(i)], float(scores[i])) for i in ids]


def hits_json(hits: list[tuple[int, Path, float]]) -> bytes:
    return json.dumps({
        "hits": [
            {"i": i, "score": score, "year": path.parent.name, "name": path.name}
            for i, path, score in hits
        ]
    }).encode()


def thumb_jpeg(path: Path, size: int = 320) -> bytes:
    im = Image.open(path)
    if getattr(im, "is_animated", False):
        im.seek(0)
    im = im.convert("RGB")
    im.thumbnail((size, size))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=70)
    return buf.getvalue()


VIDEO_MIME = {".mov": "video/quicktime", ".mp4": "video/mp4", ".m4v": "video/mp4",
              ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo"}
DOC_MIME = {".pdf": "application/pdf", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8"}
GEMMA_ID = "unsloth/embeddinggemma-300m"
GEMMA_QUERY = "task: search result | query: "


def load_jsonl_index(cache: Path, rows_file: str) -> dict | None:
    npz_path, jsonl_path = cache / "index.npz", cache / rows_file
    if not (npz_path.exists() and jsonl_path.exists()):
        return None
    feats = np.load(npz_path)["feats"].astype(np.float32)
    rows = [json.loads(l) for l in jsonl_path.read_text().splitlines() if l]
    return {"rows": rows, "feats": feats} if len(rows) == len(feats) else None


def load_text_indexes(caches: list[Path]) -> dict | None:
    parts = [ix for c in caches if (ix := load_jsonl_index(c, "chunks.jsonl"))]
    if not parts:
        return None
    return {"rows": [r for ix in parts for r in ix["rows"]],
            "feats": np.concatenate([ix["feats"] for ix in parts])}


def video_frame_jpeg(video: Path, t: float, size: int = 320) -> bytes:
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-ss", f"{t:.2f}", "-i", str(video), "-frames:v", "1",
         "-vf", f"scale={size}:-2", "-f", "image2", "-c:v", "mjpeg", "-q:v", "5", "pipe:1"],
        capture_output=True,
    )
    return proc.stdout


def top_diverse(feats: np.ndarray, vec: np.ndarray, k: int, group: list | None = None,
                per: int = 2, div: float = 0.92, skip: int | None = None) -> list[tuple[int, float]]:
    """Top-k by cosine, capped per group, greedy near-duplicate suppression (cos >= div)."""
    scores = feats @ vec.ravel()
    out, seen, kept = [], {}, []
    for i in np.argsort(-scores):
        i = int(i)
        if i == skip:
            continue
        if group is not None and seen.get(group[i], 0) >= per:
            continue
        if kept and float(np.max(feats[kept] @ feats[i])) >= div:
            continue
        if group is not None:
            seen[group[i]] = seen.get(group[i], 0) + 1
        kept.append(i)
        out.append((i, float(scores[i])))
        if len(out) >= k:
            break
    return out


def serve(index: dict, bundle, host: str, port: int, vindex: dict | None = None,
          tindex: dict | None = None, gemma=None) -> None:
    torch, processor, model, device = bundle
    lock = threading.Lock()
    paths = index["paths"]
    n = len(paths)
    n_vids = len({r["video"] for r in vindex["rows"]}) if vindex else 0
    n_docs = len({r["path"] for r in tindex["rows"]}) if tindex else 0
    sub = f"{n + n_vids + n_docs} fichiers · {n} photos · {n_vids} vidéos · {n_docs} documents"
    page = PAGE.replace("__SUB__", sub).encode()
    vthumbs: dict[int, bytes] = {}
    vgroup = [r["video"] for r in vindex["rows"]] if vindex else []

    def visual_sections(vec: np.ndarray, k: int, skip: int | None = None, vskip: int | None = None) -> dict:
        phits = top_diverse(index["feats"], vec, k, div=0.92, skip=skip)
        out = {"hits": [{"i": i, "score": s, "year": paths[i].parent.name, "name": paths[i].name} for i, s in phits]}
        if vindex:
            vhits = top_diverse(vindex["feats"], vec, 12, group=vgroup, per=2, div=0.90, skip=vskip)
            out["videos"] = [
                {"i": i, "score": s, "name": Path(vindex["rows"][i]["video"]).name, "t": vindex["rows"][i]["t"]}
                for i, s in vhits
            ]
        return out

    src_names: dict[str, str] = {}

    def doc_name(path: str) -> str:
        """Sidecar .txt files (OCR, transcripts) carry their source media path on line one."""
        if path not in src_names:
            name = Path(path).name
            if path.endswith(".txt"):
                try:
                    with open(path) as f:
                        first = f.readline().strip()
                    if first.startswith("# ") and "/" in first:
                        name = Path(first[2:]).name
                except OSError:
                    pass
            src_names[path] = name
        return src_names[path]

    def doc_section(q: str) -> dict:
        if not (tindex and gemma):
            return {}
        qv = gemma.encode([GEMMA_QUERY + q], normalize_embeddings=True)[0]
        dhits = top_diverse(tindex["feats"], qv, 24, group=[r["path"] for r in tindex["rows"]], per=2, div=0.95)
        docs = []
        seen_body: set[str] = set()
        for i, s in dhits:
            if len(docs) >= 12:
                break
            r = tindex["rows"][i]
            name = doc_name(r["path"])
            body = r["preview"].split("\n", 1)[-1]
            if body in seen_body:  # exact copies under different filenames
                continue
            seen_body.add(body)
            if r["path"].endswith(".txt") and body.startswith("# "):  # drop sidecar header line
                body = body.partition("\n")[2] or body
            docs.append({"i": i, "score": s, "name": name, "preview": " ".join(body.split())[:160]})
        return {"docs": docs}

    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            if self.path.startswith(("/t/", "/o/", "/vt/", "/vo/")):
                return
            super().log_message(fmt, *args)

        def _send(self, code: int, ctype: str, body: bytes):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store" if ctype.startswith(("application/json", "text/html")) else "max-age=3600")
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, p: Path, ctype: str):
            size = p.stat().st_size
            start, end = 0, size - 1
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                a, _, b = rng[6:].partition("-")
                try:
                    start = int(a) if a else max(0, size - int(b))
                    end = min(int(b), size - 1) if a and b else end
                except ValueError:
                    start, end = 0, size - 1
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            else:
                self.send_response(200)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(end - start + 1))
            self.end_headers()
            with open(p, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)

        def _idx(self, bound: int | None = None) -> int | None:
            try:
                i = int(self.path.rsplit("/", 1)[-1])
            except ValueError:
                return None
            return i if 0 <= i < (bound if bound is not None else n) else None

        def do_GET(self):
            u = urlparse(self.path)
            if u.path == "/":
                return self._send(200, "text/html; charset=utf-8", page)
            if u.path.startswith("/t/"):
                i = self._idx()
                if i is None:
                    return self.send_error(404)
                try:
                    return self._send(200, "image/jpeg", thumb_jpeg(paths[i]))
                except Exception:
                    return self.send_error(404)
            if u.path.startswith("/o/"):
                i = self._idx()
                if i is None:
                    return self.send_error(404)
                data = paths[i].read_bytes()
                ext = paths[i].suffix.lower()
                ctype = {".png": "image/png", ".gif": "image/gif", ".webp": "image/webp"}.get(ext, "image/jpeg")
                return self._send(200, ctype, data)
            if u.path.startswith("/vt/") and vindex:
                i = self._idx(len(vindex["rows"]))
                if i is None:
                    return self.send_error(404)
                if i not in vthumbs:
                    r = vindex["rows"][i]
                    vthumbs[i] = video_frame_jpeg(Path(r["video"]), r["t"])
                return self._send(200, "image/jpeg", vthumbs[i])
            if u.path.startswith("/v/") and vindex:
                i = self._idx(len(vindex["rows"]))
                if i is None:
                    return self.send_error(404)
                r = vindex["rows"][i]
                body = (f"<!DOCTYPE html><meta charset=utf-8><title>{Path(r['video']).name}</title>"
                        f"<body style='margin:0;background:#000'><video id=v controls autoplay playsinline "
                        f"src='/vo/{i}' style='width:100vw;height:100vh'></video>"
                        f"<script>v.currentTime={r['t']:.2f}</script>")
                return self._send(200, "text/html; charset=utf-8", body.encode())
            if u.path.startswith("/vo/") and vindex:
                i = self._idx(len(vindex["rows"]))
                if i is None:
                    return self.send_error(404)
                vp = Path(vindex["rows"][i]["video"])
                return self._send_file(vp, VIDEO_MIME.get(vp.suffix.lower(), "video/mp4"))
            if u.path.startswith("/do/") and tindex:
                i = self._idx(len(tindex["rows"]))
                if i is None:
                    return self.send_error(404)
                dp = Path(tindex["rows"][i]["path"])
                ctype = DOC_MIME.get(dp.suffix.lower(), "text/plain; charset=utf-8")
                return self._send(200, ctype, dp.read_bytes())
            if u.path == "/search":
                qs = parse_qs(u.query)
                k = int((qs.get("k") or ["48"])[0])
                like = (qs.get("like") or [""])[0]
                if like:
                    try:
                        i = int(like)
                    except ValueError:
                        return self.send_error(400)
                    if not (0 <= i < n):
                        return self.send_error(404)
                    with lock:
                        out = visual_sections(index["feats"][i], k, skip=i)
                    return self._send(200, "application/json", json.dumps(out).encode())
                vlike = (qs.get("vlike") or [""])[0]
                if vlike and vindex:
                    try:
                        i = int(vlike)
                    except ValueError:
                        return self.send_error(400)
                    if not (0 <= i < len(vindex["rows"])):
                        return self.send_error(404)
                    with lock:
                        out = visual_sections(vindex["feats"][i], k, vskip=i)
                    return self._send(200, "application/json", json.dumps(out).encode())
                q = (qs.get("q") or [""])[0].strip()
                if not q:
                    return self._send(200, "application/json", b'{"hits":[]}')
                with lock:
                    vec = embed_text(torch, processor, model, device, q)
                    out = visual_sections(vec, k)
                    out.update(doc_section(q))
                return self._send(200, "application/json", json.dumps(out).encode())
            self.send_error(404)

        def do_POST(self):
            u = urlparse(self.path)
            if u.path != "/search":
                return self.send_error(404)
            k = int((parse_qs(u.query).get("k") or ["48"])[0])
            nbody = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(nbody)
            try:
                im = Image.open(io.BytesIO(raw))
                if getattr(im, "is_animated", False):
                    im.seek(0)
                im = im.convert("RGB")
                im.thumbnail((THUMB, THUMB))
            except Exception:
                return self.send_error(400, "bad image")
            with lock:
                vec = embed_images(torch, processor, model, device, [im])
                out = visual_sections(vec, k)
            self._send(200, "application/json", json.dumps(out).encode())

    httpd = ThreadingHTTPServer((host, port), H)
    print(f"http://{host}:{port}  {n} photos · {n_vids} vidéos · {n_docs} docs", flush=True)
    httpd.serve_forever()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=["index", "search", "demo", "serve"])
    p.add_argument("query", nargs="*", help="text query, or image path for --image")
    p.add_argument("--photos", type=Path, default=Path("/Users/vbrajon/Downloads/PastDrive/supabase/storage/photos"))
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek"))
    p.add_argument("--k", type=int, default=12)
    p.add_argument("--image", action="store_true", help="treat query as an image path")
    p.add_argument("--html", type=Path, default=Path("tools/data/seek/results.html"))
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--video-cache", type=Path, default=Path("tools/data/seek/video"))
    p.add_argument("--text-cache", type=Path, action="append",
                   help="text index dir (repeatable); default tools/data/seek/{text,tx,ox}")
    args = p.parse_args(argv)

    if args.command == "index":
        build_index(args.photos, args.cache)
        return 0

    index = load_index(args.cache)
    if index is None:
        index = build_index(args.photos, args.cache)

    torch, processor, model, device = load_model()

    if args.command == "serve":
        vindex = load_jsonl_index(args.video_cache, "frames.jsonl")
        tindex = load_text_indexes(args.text_cache or [Path("tools/data/seek/text"), Path("tools/data/seek/tx"), Path("tools/data/seek/ox")])
        gemma = None
        if tindex:
            from sentence_transformers import SentenceTransformer

            gemma = SentenceTransformer(GEMMA_ID, device=device, model_kwargs={"torch_dtype": torch.bfloat16})
        serve(index, (torch, processor, model, device), args.host, args.port, vindex, tindex, gemma)
        return 0

    if args.command == "search":
        q = " ".join(args.query).strip()
        if not q:
            raise SystemExit("need a query")
        vec = embed_images(torch, processor, model, device, [load_thumb(Path(q))]) if args.image else embed_text(torch, processor, model, device, q)
        hits = search(index, vec, args.k)
        for _, path, score in hits:
            print(f"{score:.4f}\t{path}")
        write_html(args.html, [{"query": q, "hits": [(path, score) for _, path, score in hits]}])
        return 0

    queries = args.query or DEFAULT_QUERIES
    sections = []
    for q in queries:
        t0 = time.time()
        vec = embed_text(torch, processor, model, device, q)
        hits = search(index, vec, args.k)
        print(f"\n{q}  ({time.time() - t0:.2f}s)", flush=True)
        for _, path, score in hits[:8]:
            print(f"  {score:.3f}  {path.parent.name}/{path.name}", flush=True)
        sections.append({"query": q, "hits": [(path, score) for _, path, score in hits]})
    write_html(args.html, sections)
    return 0


def jpeg_data_uri(path: Path, size: int = 320) -> str:
    im = load_thumb(path) if size == THUMB else Image.open(path).convert("RGB")
    if size != THUMB:
        im.thumbnail((size, size))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=72)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def write_html(out: Path, sections: list[dict]) -> None:
    cards = []
    for sec in sections:
        tiles = []
        for path, score in sec["hits"]:
            uri = jpeg_data_uri(path)
            name = path.name
            year = path.parent.name
            tiles.append(
                f'<figure><img src="{uri}" alt=""><figcaption>{score:.3f} · {year}/{name}</figcaption></figure>'
            )
        cards.append(
            f"<section><h2>{_esc(sec['query'])}</h2><div class='grid'>{''.join(tiles)}</div></section>"
        )
    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Seek</title>
<style>
  :root {{
    color-scheme: light dark;
    --bg: #efece6; --fg: #1a1916; --muted: #6b6560; --tile: #ddd6cc; --line: #ddd6cc;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{ --bg: #0c0c0b; --fg: #f3f1ec; --muted: #8a847c; --tile: #1c1b19; --line: #3a3632; }}
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; background: var(--bg); color: var(--fg);
    font: 15px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }}
  header {{ padding: 28px 24px 8px; }}
  h1 {{ font-size: 28px; font-weight: 650; letter-spacing: -0.04em; margin: 0; }}
  .sub {{ color: var(--muted); margin-top: 6px; font-size: 13px; }}
  section {{ padding: 16px 24px 28px; }}
  h2 {{ font-size: 16px; font-weight: 600; margin: 0 0 12px; }}
  .grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 6px; }}
  figure {{ margin: 0; background: var(--tile); border-radius: 6px; overflow: hidden; }}
  img {{ display: block; width: 100%; height: 140px; object-fit: cover; }}
  figcaption {{ font-size: 10px; color: var(--muted); padding: 6px 8px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
</style>
</head>
<body>
<header>
  <h1>Seek</h1>
  <div class="sub">SigLIP {MODEL_ID} · thumbnails {THUMB}px · cosine</div>
</header>
{"".join(cards)}
</body>
</html>
"""
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html)
    print(f"wrote {out}", flush=True)


def _esc(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


if __name__ == "__main__":
    sys.exit(main())
