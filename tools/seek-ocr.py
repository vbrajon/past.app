#!/usr/bin/env python3
"""Apple Vision OCR: images + scanned PDFs -> text sidecars (json + txt) for the text index.

  uv run tools/seek-ocr.py --root tools/data/staging/gdrive --cache tools/data/seek/ocr
  uv run tools/seek-text.py index --root tools/data/seek/ocr/txt --cache tools/data/seek/ox
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["pyobjc-framework-Vision", "pyobjc-framework-Quartz", "pymupdf"]
# ///

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

import Vision
from Foundation import NSURL

LANGS = ["fr-FR", "en-US"]
IMG_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".tiff", ".gif"}
MIN_PDF_CHARS = 100   # doc with less embedded text -> treated as scanned
MAX_PAGES = 40
DPI = 200


def make_request() -> Vision.VNRecognizeTextRequest:
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(True)
    req.setRecognitionLanguages_(LANGS)
    return req


def _lines(req) -> list[str]:
    out = []
    for obs in req.results() or []:
        cand = obs.topCandidates_(1)
        if cand.count():
            out.append(str(cand.objectAtIndex_(0).string()))
    return out


def ocr_url(path: Path) -> list[str]:
    handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(
        NSURL.fileURLWithPath_(str(path)), None)
    req = make_request()
    ok, _err = handler.performRequests_error_([req], None)
    return _lines(req) if ok else []


def ocr_png_bytes(data: bytes) -> list[str]:
    handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(data, None)
    req = make_request()
    ok, _err = handler.performRequests_error_([req], None)
    return _lines(req) if ok else []


def pdf_lines(path: Path) -> tuple[list[str], int] | None:
    """OCR a PDF if it has no embedded text layer. Returns (lines, pages) or None if not scanned."""
    import pymupdf

    with pymupdf.open(path) as doc:
        embedded = sum(len(page.get_text()) for page in doc)
        if embedded >= MIN_PDF_CHARS:
            return None
        lines: list[str] = []
        pages = min(len(doc), MAX_PAGES)
        for i in range(pages):
            png = doc[i].get_pixmap(dpi=DPI).tobytes("png")
            lines.extend(ocr_png_bytes(png))
        return lines, pages


def key_of(path: Path, mtime: float) -> str:
    return hashlib.sha1(f"{path}:{mtime}".encode()).hexdigest()[:16]


def write_txt(txt_dir: Path, path: Path, lines: list[str]) -> None:
    """Materialize the text sidecar — on cache hit AND miss, so any tool that
    fills the JSON cache (seek_ocr_vision.py import included) feeds seek-text.
    Name = stem + stable hash of the resolved path: `IMG_0001.HEIC` exists in
    several years (bare stem overwrote across folders), and an mtime-keyed
    name would leak a stale sidecar after every file edit. Overwritten on
    every record; removed when the text disappears. Legacy stem-only
    sidecars for the same source are migrated."""
    key = hashlib.sha1(str(path.resolve()).encode()).hexdigest()[:8]
    out = txt_dir / f"{path.stem}-{key}.txt"
    header = f"# {path.resolve()}"
    legacy = txt_dir / f"{path.stem}.txt"
    try:
        if legacy.exists() and legacy.read_text().splitlines()[:1] == [header]:
            legacy.unlink()
    except Exception:
        pass
    if not lines:
        out.unlink(missing_ok=True)
        return
    out.write_text("\n".join([header] + lines))


def list_files(root: Path) -> list[Path]:
    exts = IMG_EXTS | {".pdf"}
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in exts)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/ocr"))
    p.add_argument("--limit", type=int, default=0)
    a = p.parse_args(argv)

    json_dir, txt_dir = a.cache / "json", a.cache / "txt"
    json_dir.mkdir(parents=True, exist_ok=True)
    txt_dir.mkdir(parents=True, exist_ok=True)

    files = list_files(a.root)
    if a.limit:
        files = files[: a.limit]
    print(f"{len(files)} files under {a.root}", flush=True)

    t0 = time.time()
    n_done = n_text = n_skipped_pdf = 0
    tot_lines = 0
    for j, path in enumerate(files):
        mtime = path.stat().st_mtime
        out_json = json_dir / f"{key_of(path, mtime)}.json"
        if out_json.exists():
            rec = json.loads(out_json.read_text())
        else:
            t1 = time.time()
            if path.suffix.lower() == ".pdf":
                got = pdf_lines(path)
                if got is None:  # real text layer, seek-text handles it
                    n_skipped_pdf += 1
                    continue
                lines, pages = got
            else:
                lines, pages = ocr_url(path), 1
            rec = {"path": str(path), "mtime": mtime, "pages": pages,
                   "ms": round((time.time() - t1) * 1000), "lines": lines}
            out_json.write_text(json.dumps(rec, ensure_ascii=False))
        write_txt(txt_dir, path, rec["lines"])
        n_done += 1
        n_text += bool(rec["lines"])
        tot_lines += len(rec["lines"])
        if (j + 1) % 100 == 0 or j + 1 == len(files):
            print(f"  {j + 1}/{len(files)}  {n_text} with text  {(time.time() - t0) / max(n_done, 1) * 1000:.0f} ms/file", flush=True)

    print(f"\n{n_done} OCRed ({n_skipped_pdf} PDFs with text layer skipped), text in {n_text}, "
          f"{tot_lines} lines, {time.time() - t0:.0f}s total", flush=True)
    print(f"index them: uv run tools/seek-text.py index --root {txt_dir} --cache tools/data/seek/ox", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
