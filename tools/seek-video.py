#!/usr/bin/env python3
"""Video keyframe SigLIP search: scene-cut + periodic frames, embedding dedup, query by text.

  uv run tools/seek-video.py index --root ~/DriveData/photos/2022 --cache tools/data/seek/video
  uv run tools/seek-video.py query "swimming pool" "birthday cake" -k 8 --html tools/data/seek/video/results.html
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["torch", "transformers>=4.44", "numpy", "pillow", "sentencepiece", "protobuf"]
# ///

from __future__ import annotations

import argparse
import base64
import io
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

MODEL_ID = "google/siglip-base-patch16-224"
SCENE = 0.27      # scene-cut threshold
PERIOD = 10.0     # fallback: at least one candidate every PERIOD seconds
DUP = 0.90        # cosine >= DUP against a kept frame of the same video -> dropped
BATCH = 32
EXTS = {".mov", ".mp4", ".m4v", ".avi", ".mkv", ".webm"}


def list_videos(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in EXTS)


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True,
    ).stdout.strip()
    return float(out) if out else 0.0


def extract_candidates(video: Path, tmpdir: Path) -> list[tuple[float, Path]]:
    """Scene cuts + first frame + at most PERIOD seconds between candidates."""
    sel = f"eq(n\\,0)+gt(scene\\,{SCENE})+gte(t-prev_selected_t\\,{PERIOD})"
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-i", str(video),
         "-vf", f"select='{sel}',showinfo,scale=384:-2", "-fps_mode", "vfr",
         "-q:v", "3", str(tmpdir / "f_%05d.jpg")],
        capture_output=True, text=True,
    )
    times = [float(m) for m in re.findall(r"pts_time:([0-9.]+)", proc.stderr)]
    frames = sorted(tmpdir.glob("f_*.jpg"))
    return list(zip(times, frames))


def load_model():
    import torch
    from transformers import AutoModel, AutoProcessor

    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(MODEL_ID)
    model = AutoModel.from_pretrained(MODEL_ID).to(device).eval()
    return torch, processor, model, device


def _norm(feats: np.ndarray) -> np.ndarray:
    return feats / np.linalg.norm(feats, axis=-1, keepdims=True)


def _tensor(out):
    return out.pooler_output if hasattr(out, "pooler_output") else out


def embed_images(bundle, images: list[Image.Image]) -> np.ndarray:
    torch, processor, model, device = bundle
    out = []
    for i in range(0, len(images), BATCH):
        with torch.no_grad():
            inputs = processor(images=images[i : i + BATCH], return_tensors="pt").to(device)
            feats = model.get_image_features(**inputs)
        out.append(_tensor(feats).cpu().numpy().astype(np.float32))
    return _norm(np.concatenate(out)) if out else np.zeros((0, 768), np.float32)


def embed_text(bundle, text: str) -> np.ndarray:
    torch, processor, model, device = bundle
    with torch.no_grad():
        inputs = processor(text=[text], return_tensors="pt", padding="max_length").to(device)
        feats = model.get_text_features(**inputs)
    return _norm(_tensor(feats).cpu().numpy().astype(np.float32))[0]


def cache_paths(cache: Path) -> tuple[Path, Path, Path]:
    cache.mkdir(parents=True, exist_ok=True)
    return cache / "index.npz", cache / "frames.jsonl", cache / "meta.json"


def load_index(cache: Path) -> dict | None:
    npz_path, jsonl_path, _ = cache_paths(cache)
    if not (npz_path.exists() and jsonl_path.exists()):
        return None
    feats = np.load(npz_path)["feats"].astype(np.float32)
    rows = [json.loads(l) for l in jsonl_path.read_text().splitlines() if l]
    return {"rows": rows, "feats": feats} if len(rows) == len(feats) else None


def save_index(cache: Path, rows: list[dict], feats: np.ndarray) -> None:
    npz_path, jsonl_path, meta_path = cache_paths(cache)
    np.savez_compressed(npz_path, feats=feats.astype(np.float16))
    jsonl_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows))
    meta_path.write_text(json.dumps({"model": MODEL_ID, "n": len(rows), "dim": int(feats.shape[1]),
                                     "scene": SCENE, "period": PERIOD, "dup": DUP}))


def build_index(root: Path, cache: Path) -> dict:
    videos = list_videos(root)
    print(f"{len(videos)} videos under {root}", flush=True)
    prev = load_index(cache) or {"rows": [], "feats": np.zeros((0, 768), np.float32)}
    old: dict[str, list[int]] = {}
    for i, r in enumerate(prev["rows"]):
        old.setdefault(r["video"], []).append(i)

    bundle = None
    rows: list[dict] = []
    feats_parts: list[np.ndarray] = []
    tot_dur = tot_cand = tot_kept = tot_dup = 0.0
    t0 = time.time()
    for vi, video in enumerate(videos):
        mtime = video.stat().st_mtime
        cached = old.get(str(video))
        if cached and prev["rows"][cached[0]]["mtime"] == mtime:
            for i in cached:
                rows.append(prev["rows"][i])
                feats_parts.append(prev["feats"][i : i + 1])
            tot_dur += prev["rows"][cached[0]]["dur"]
            tot_kept += len(cached)
            continue
        if bundle is None:
            bundle = load_model()
        dur = probe_duration(video)
        with tempfile.TemporaryDirectory() as td:
            cand = extract_candidates(video, Path(td))
            images = []
            for _, fp in cand:
                images.append(Image.open(fp).convert("RGB"))
            cf = embed_images(bundle, images)
        kept_idx: list[int] = []
        for i in range(len(cand)):
            if kept_idx and float(np.max(cf[kept_idx] @ cf[i])) >= DUP:
                continue
            kept_idx.append(i)
        for i in kept_idx:
            rows.append({"video": str(video), "mtime": mtime, "dur": round(dur, 2), "t": round(cand[i][0], 2)})
            feats_parts.append(cf[i : i + 1])
        tot_dur += dur
        tot_cand += len(cand)
        tot_kept += len(kept_idx)
        tot_dup += len(cand) - len(kept_idx)
        if (vi + 1) % 10 == 0 or vi + 1 == len(videos):
            print(f"  {vi + 1}/{len(videos)}  {tot_dur / 60:.1f} min video  "
                  f"{(vi + 1) / max(time.time() - t0, 1e-6):.2f} videos/s", flush=True)

    feats = np.concatenate(feats_parts) if feats_parts else np.zeros((0, 768), np.float32)
    save_index(cache, rows, feats)

    # cross-video near-dup report
    cross = 0
    if len(rows) and len(rows) <= 20000:
        vids = np.array([hash(r["video"]) for r in rows])
        sims = feats @ feats.T
        np.fill_diagonal(sims, -1)
        best = np.argmax(sims, axis=1)
        cross = int(np.sum((sims[np.arange(len(rows)), best] >= DUP) & (vids != vids[best])))

    mins = tot_dur / 60
    vec_b = feats.shape[1] * 2  # fp16
    meta_b = 90  # jsonl row ~90 B
    print(f"\nvideos {len(videos)} — {mins:.1f} min total", flush=True)
    print(f"candidates {int(tot_cand)} ({tot_cand / max(mins, 1e-6):.1f}/min) -> kept {int(tot_kept)} "
          f"({tot_kept / max(mins, 1e-6):.1f}/min), intra-video dup dropped {int(tot_dup)} "
          f"({100 * tot_dup / max(tot_cand, 1):.0f}%)", flush=True)
    print(f"cross-video near-dups still in index (cos>={DUP}): {cross} ({100 * cross / max(len(rows), 1):.0f}%)", flush=True)
    print(f"index: {len(rows)} × {feats.shape[1]} = {len(rows) * (vec_b + meta_b) / 1024:.0f} KB "
          f"({(vec_b + meta_b) * tot_kept / max(mins, 1e-6) / 1024:.1f} KB/min video)", flush=True)
    return {"rows": rows, "feats": feats}


def frame_data_uri(video: Path, t: float, size: int = 320) -> str:
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-ss", f"{t:.2f}", "-i", str(video),
         "-frames:v", "1", "-vf", f"scale={size}:-2", "-f", "image2", "-c:v", "mjpeg", "-q:v", "5", "pipe:1"],
        capture_output=True,
    )
    return "data:image/jpeg;base64," + base64.b64encode(proc.stdout).decode("ascii")


def query_index(index: dict, bundle, q: str, k: int) -> list[tuple[float, dict]]:
    qv = embed_text(bundle, q)
    scores = index["feats"] @ qv
    hits, seen = [], {}
    for i in np.argsort(-scores):
        r = index["rows"][int(i)]
        if seen.get(r["video"], 0) >= 2:  # max 2 frames per video
            continue
        seen[r["video"]] = seen.get(r["video"], 0) + 1
        hits.append((float(scores[i]), r))
        if len(hits) >= k:
            break
    return hits


def write_html(out: Path, sections: list[dict]) -> None:
    parts = ["<!DOCTYPE html><meta charset=utf-8><body style='background:#111;color:#eee;font:14px system-ui'>"]
    for s in sections:
        parts.append(f"<h2>{s['query']}</h2><div style='display:flex;flex-wrap:wrap;gap:8px'>")
        for score, r, uri in s["hits"]:
            name = Path(r["video"]).name
            mmss = f"{int(r['t']) // 60}:{int(r['t']) % 60:02d}"
            parts.append(f"<figure style='margin:0'><img src='{uri}' style='height:180px;border-radius:6px'>"
                         f"<figcaption>{score:+.3f} {name} @{mmss}</figcaption></figure>")
        parts.append("</div>")
    out.write_text("".join(parts))
    print(f"wrote {out}", flush=True)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("cmd", choices=["index", "query"])
    p.add_argument("queries", nargs="*")
    p.add_argument("--root", type=Path, default=Path.home() / "DriveData/photos")
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/video"))
    p.add_argument("-k", type=int, default=8)
    p.add_argument("--html", type=Path)
    a = p.parse_args(argv)

    if a.cmd == "index":
        build_index(a.root, a.cache)
        return 0
    index = load_index(a.cache)
    if index is None:
        raise SystemExit("no index; run: seek_video.py index")
    bundle = load_model()
    sections = []
    for q in a.queries:
        hits = query_index(index, bundle, q, a.k)
        print(f"\n=== {q}")
        for score, r in hits:
            print(f"{score:+.3f}  {r['video']}  @{r['t']:.1f}s")
        if a.html:
            sections.append({"query": q, "hits": [(s, r, frame_data_uri(Path(r["video"]), r["t"])) for s, r in hits]})
    if a.html and sections:
        write_html(a.html, sections)
    return 0


if __name__ == "__main__":
    sys.exit(main())
