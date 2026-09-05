#!/usr/bin/env python3
"""Drive-id OCR import — composition over tools/seek-ocr.py (single Vision engine).

  uv run tools/seek_ocr_vision.py --map tools/data/seek/vision/map.json --root ~/DriveData/photos

Maps drive ids -> local full-res files and emits JSONL {id, txt} for the web
importer (a web session packs it into ocr/ chunks; tools never see the MK).
OCR itself is seek-ocr.py's engine, and results are read from/written to its
shared JSON cache (tools/data/seek/ocr/json, sha1(path:mtime) keys) so seek-ocr /
seek-text runs and this importer never OCR the same file twice.
Parallel (--jobs) for initial imports; resume-safe on both cache and output.
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["pyobjc-framework-Vision", "pyobjc-framework-Quartz", "pymupdf"]
# ///
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

CAP = 500  # match the client-side cap

_ENGINE = None


def engine():
    """Load tools/seek-ocr.py as a module (hyphenated name needs importlib)."""
    global _ENGINE
    if _ENGINE is None:
        spec = importlib.util.spec_from_file_location("seek_ocr", Path(__file__).parent / "seek-ocr.py")
        _ENGINE = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_ENGINE)
    return _ENGINE


def ocr_one(job: tuple[str, str, str, str]) -> tuple[str, str]:
    """Worker: (id, local path, cache json path, txt dir) -> (id, joined text)."""
    pid, path, cache_json, txt_dir = job
    eng = engine()
    p = Path(path)
    mtime = p.stat().st_mtime
    t1 = time.time()
    lines = eng.ocr_url(p)
    rec = {"path": str(p), "mtime": mtime, "pages": 1, "ms": round((time.time() - t1) * 1000), "lines": lines}
    Path(cache_json).write_text(json.dumps(rec, ensure_ascii=False))
    eng.write_txt(Path(txt_dir), p, lines)
    return pid, " ".join(lines)[:CAP]


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--map", type=Path, default=Path("tools/data/seek/vision/map.json"))
    p.add_argument("--root", type=Path, default=Path.home() / "DriveData/photos")
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/ocr"))
    p.add_argument("--out", type=Path, default=Path("tools/data/seek/vision/ocr.jsonl"))
    p.add_argument("--jobs", type=int, default=8)
    p.add_argument("--limit", type=int, default=0)
    a = p.parse_args(argv)

    eng = engine()
    json_dir = a.cache / "json"
    txt_dir = a.cache / "txt"
    json_dir.mkdir(parents=True, exist_ok=True)
    txt_dir.mkdir(parents=True, exist_ok=True)

    mapping = json.loads(a.map.read_text())
    done = set()
    if a.out.exists():
        for line in a.out.read_text().splitlines():
            try:
                done.add(json.loads(line)["id"])
            except Exception:
                pass

    jobs = []
    cached = missing = 0
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with a.out.open("a") as f:
        for pid, drive_path in mapping.items():
            if pid in done:
                continue
            local = a.root / drive_path.removeprefix("/photos/")
            if not local.is_file():
                missing += 1
                continue
            mtime = local.stat().st_mtime
            cache_json = json_dir / f"{eng.key_of(local, mtime)}.json"
            if cache_json.exists():  # already OCRed by seek-ocr.py or a prior run
                rec = json.loads(cache_json.read_text())
                eng.write_txt(txt_dir, local, rec["lines"])  # hit-path sidecar for seek-text
                f.write(json.dumps({"id": pid, "txt": " ".join(rec["lines"])[:CAP]}, ensure_ascii=False) + "\n")
                cached += 1
                continue
            jobs.append((pid, str(local), str(cache_json), str(txt_dir)))
        if a.limit:
            jobs = jobs[: a.limit]
        print(f"{len(mapping)} mapped, {len(done)} done, {cached} from cache, {missing} missing locally, {len(jobs)} to OCR", flush=True)

        n = with_text = 0
        with ProcessPoolExecutor(max_workers=a.jobs) as ex:
            for pid, txt in ex.map(ocr_one, jobs, chunksize=8):
                f.write(json.dumps({"id": pid, "txt": txt}, ensure_ascii=False) + "\n")
                n += 1
                if txt:
                    with_text += 1
                if n % 200 == 0:
                    f.flush()
                    print(f"{n}/{len(jobs)} ({with_text} with text)", flush=True)
    print(f"done {n} new ({with_text} with text) + {cached} cached -> {a.out}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
