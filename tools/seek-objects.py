#!/usr/bin/env python3
"""YOLO-World object detection: open-vocab boxes on photos, indexed as jsonl, queried by label.

  uv run tools/seek-objects.py index --root ~/DriveData/photos/2022 --cache tools/data/seek/objects
  uv run tools/seek-objects.py query spoon dog --html tools/data/seek/objects/results.html
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["ultralytics>=8.3", "pillow", "numpy", "clip @ git+https://github.com/ultralytics/CLIP.git"]
# ///

from __future__ import annotations

import argparse
import base64
import io
import json
import sys
import time
from pathlib import Path

from PIL import Image, ImageDraw

TOOLS = Path(__file__).resolve().parent
MODEL_PT = TOOLS / "data" / "models" / "yolov8s-worldv2.pt"
VOCAB = ["person", "baby", "dog", "cat", "bicycle", "stroller", "car", "high chair",
         "spoon", "plate of food", "bottle", "toy", "book", "laptop", "phone",
         "swimming pool", "birthday cake", "guitar", "christmas tree", "shoe"]
CONF = 0.25
SIDE = 640
EXTS = {".jpg", ".jpeg", ".png", ".webp"}


def list_photos(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in EXTS)


def load_model(vocab: list[str]):
    import ultralytics.utils as uu
    from ultralytics import YOLOWorld, settings

    # CLIP text encoder cache: settings persists for future runs, the patch covers this one
    settings.update({"weights_dir": str(TOOLS / "data" / "models")})
    uu.WEIGHTS_DIR = TOOLS / "data" / "models"
    model = YOLOWorld(str(MODEL_PT))
    model.set_classes(vocab)
    return model


def detect(model, im: Image.Image) -> list[dict]:
    r = model.predict(im, conf=CONF, verbose=False, device="mps")[0]
    return [
        {"box": [round(float(v)) for v in b.xyxy[0]], "label": r.names[int(b.cls[0])], "conf": round(float(b.conf[0]), 2)}
        for b in r.boxes
    ]


def thumb(path: Path) -> Image.Image:
    im = Image.open(path).convert("RGB")
    im.thumbnail((SIDE, SIDE))
    return im


def jsonl_path(cache: Path) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    return cache / "detections.jsonl"


def load_rows(cache: Path) -> list[dict]:
    p = jsonl_path(cache)
    return [json.loads(l) for l in p.read_text().splitlines() if l] if p.exists() else []


def build_index(root: Path, cache: Path, vocab: list[str]) -> None:
    photos = list_photos(root)
    old = {r["path"]: r for r in load_rows(cache)}
    rows, todo = [], []
    for p in photos:
        mtime = p.stat().st_mtime
        hit = old.get(str(p))
        if hit and hit["mtime"] == mtime and hit.get("vocab") == vocab:
            rows.append(hit)
        else:
            todo.append((p, mtime))
    print(f"{len(photos)} photos under {root}, cached {len(rows)}, to detect {len(todo)}", flush=True)

    if todo:
        model = load_model(vocab)
        t0 = time.time()
        for j, (p, mtime) in enumerate(todo):
            try:
                objs = detect(model, thumb(p))
            except Exception as e:
                print(f"skip {p}: {e}", flush=True)
                continue
            rows.append({"path": str(p), "mtime": mtime, "vocab": vocab, "objects": objs})
            if (j + 1) % 100 == 0 or j + 1 == len(todo):
                dt = time.time() - t0
                print(f"  {j + 1}/{len(todo)}  {1000 * dt / (j + 1):.0f} ms/img  ETA {(len(todo) - j - 1) * dt / (j + 1) / 60:.0f} min", flush=True)

    rows.sort(key=lambda r: r["path"])
    jsonl_path(cache).write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows))
    counts: dict[str, int] = {}
    for r in rows:
        for o in r["objects"]:
            counts[o["label"]] = counts.get(o["label"], 0) + 1
    kb = jsonl_path(cache).stat().st_size / 1024
    print(f"\nindex {len(rows)} photos — {kb:.0f} KB ({1024 * kb / max(len(rows), 1):.0f} B/photo)", flush=True)
    for label, n in sorted(counts.items(), key=lambda kv: -kv[1]):
        print(f"  {n:5d}  {label}", flush=True)


def draw_card(r: dict, labels: set[str]) -> str:
    im = thumb(Path(r["path"]))
    d = ImageDraw.Draw(im)
    for o in r["objects"]:
        if labels and o["label"] not in labels:
            continue
        x1, y1, x2, y2 = o["box"]
        d.rectangle([x1, y1, x2, y2], outline="#ff5", width=3)
        d.text((x1 + 4, max(0, y1 - 14)), f"{o['label']} {o['conf']:.2f}", fill="#ff5")
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=80)
    uri = base64.b64encode(buf.getvalue()).decode()
    return (f"<figure style='margin:0'><img src='data:image/jpeg;base64,{uri}' style='height:240px;border-radius:6px'>"
            f"<figcaption style='font:11px monospace;color:#aaa'>{Path(r['path']).name}</figcaption></figure>")


def query_index(cache: Path, labels: list[str], k: int, html: Path | None) -> None:
    rows = load_rows(cache)
    want = set(labels)
    hits = []
    for r in rows:
        best = max((o["conf"] for o in r["objects"] if o["label"] in want), default=0.0)
        if best:
            hits.append((best, r))
    hits.sort(key=lambda h: -h[0])
    print(f"{len(hits)} photos with {labels}")
    for conf, r in hits[:k]:
        found = ", ".join(f"{o['label']} {o['conf']:.2f}" for o in r["objects"] if o["label"] in want)
        print(f"  {conf:.2f}  {r['path']}  [{found}]")
    if html:
        cards = [draw_card(r, want) for _, r in hits[:k]]
        html.write_text("<!DOCTYPE html><meta charset=utf-8><body style='background:#111;display:flex;flex-wrap:wrap;gap:8px'>"
                        + "".join(cards))
        print(f"wrote {html}", flush=True)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("cmd", choices=["index", "query"])
    p.add_argument("labels", nargs="*")
    p.add_argument("--root", type=Path, default=Path.home() / "DriveData/photos")
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/objects"))
    p.add_argument("--vocab", help="comma-separated open-vocab prompts (default: 20 classes perso)")
    p.add_argument("-k", type=int, default=12)
    p.add_argument("--html", type=Path)
    a = p.parse_args(argv)

    vocab = [v.strip() for v in a.vocab.split(",")] if a.vocab else VOCAB
    if a.cmd == "index":
        build_index(a.root, a.cache, vocab)
        return 0
    if not a.labels:
        raise SystemExit("query needs labels, e.g.: seek-objects.py query spoon dog")
    query_index(a.cache, a.labels, a.k, a.html)
    return 0


if __name__ == "__main__":
    sys.exit(main())
