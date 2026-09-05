#!/usr/bin/env python3
"""Parakeet transcription: audio/video -> text sidecars (json + txt) for the text index.

  uv run tools/seek-scribe.py --root ~/DriveData/photos/2022 --cache tools/data/seek/transcripts --limit 20
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["parakeet-mlx>=0.3"]
# ///

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

MODEL_ID = "mlx-community/parakeet-tdt-0.6b-v3"  # multilingual (fr included), 0.6B
EXTS = {".mov", ".mp4", ".m4v", ".m4a", ".mp3", ".wav", ".aac", ".flac", ".ogg", ".webm", ".mkv"}


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True,
    ).stdout.strip()
    return float(out) if out else 0.0


def has_audio(path: Path) -> bool:
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True,
    ).stdout.strip()
    return bool(out)


def key_of(path: Path, mtime: float) -> str:
    return hashlib.sha1(f"{path}:{mtime}".encode()).hexdigest()[:16]


def list_media(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in EXTS)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/transcripts"))
    p.add_argument("--limit", type=int, default=0)
    a = p.parse_args(argv)

    json_dir, txt_dir = a.cache / "json", a.cache / "txt"
    json_dir.mkdir(parents=True, exist_ok=True)
    txt_dir.mkdir(parents=True, exist_ok=True)

    media = list_media(a.root)
    if a.limit:
        media = media[: a.limit]
    print(f"{len(media)} media files under {a.root}", flush=True)

    from parakeet_mlx import from_pretrained

    t0 = time.time()
    model = from_pretrained(MODEL_ID)
    print(f"model loaded in {time.time() - t0:.1f}s", flush=True)

    tot_audio = tot_wall = 0.0
    n_speech = n_done = 0
    for path in media:
        mtime = path.stat().st_mtime
        key = key_of(path, mtime)
        out_json = json_dir / f"{key}.json"
        if out_json.exists():
            rec = json.loads(out_json.read_text())
        else:
            if not has_audio(path):
                print(f"  --   no audio  {path.name}", flush=True)
                continue
            dur = probe_duration(path)
            t0 = time.time()
            try:
                result = model.transcribe(str(path), chunk_duration=120.0, overlap_duration=10.0)
            except Exception as e:
                print(f"skip {path}: {e}", flush=True)
                continue
            wall = time.time() - t0
            segs = [
                {"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()}
                for s in result.sentences if s.text.strip()
            ]
            rec = {"path": str(path), "mtime": mtime, "duration": round(dur, 2),
                   "wall": round(wall, 2), "text": result.text.strip(), "segments": segs}
            out_json.write_text(json.dumps(rec, ensure_ascii=False))
            if rec["text"]:
                lines = [f"# {path.resolve()}"] + [s["text"] for s in segs]
                (txt_dir / f"{path.stem}.txt").write_text("\n".join(lines))
        tot_audio += rec["duration"]
        tot_wall += rec.get("wall", 0.0)
        n_done += 1
        speech = len(rec["text"]) > 20
        n_speech += speech
        xrt = rec["duration"] / rec["wall"] if rec.get("wall") else 0
        head = rec["text"][:70].replace("\n", " ")
        print(f"  {rec['duration']:6.1f}s  {rec.get('wall', 0):5.1f}s  ×{xrt:5.1f}  {path.name}  {head!r}", flush=True)

    if n_done:
        print(f"\n{n_done} files, {tot_audio / 60:.1f} min audio in {tot_wall / 60:.1f} min wall "
              f"(×{tot_audio / max(tot_wall, 1e-6):.1f} realtime), speech in {n_speech}/{n_done}", flush=True)
        print(f"transcripts: {json_dir} — index them: uv run tools/seek-text.py index --root {txt_dir}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
