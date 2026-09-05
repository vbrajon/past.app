#!/usr/bin/env python3
"""EmbeddingGemma text search: index documents (pdf, md, txt, csv, xlsx, html), query by text.

  uv run tools/seek-text.py index --root tools/data/staging/gdrive --cache tools/data/seek/text
  uv run tools/seek-text.py query "charges de copropriété ravalement" -k 10
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["sentence-transformers>=5.1", "torch", "numpy", "pymupdf", "openpyxl"]
# ///

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import sys
import time
from pathlib import Path

import numpy as np

MODEL_ID = "unsloth/embeddinggemma-300m"  # ungated mirror of google/embeddinggemma-300m
DOC_PROMPT = "title: none | text: "
QUERY_PROMPT = "task: search result | query: "
CHUNK_CHARS = 1800
MIN_CHUNK = 80
BATCH = 64
EXTS = {".pdf", ".md", ".txt", ".csv", ".html", ".htm", ".xlsx", ".json"}


def extract(path: Path) -> str:
    ext = path.suffix.lower()
    if ext == ".pdf":
        import pymupdf as fitz

        with fitz.open(path) as doc:
            return "\n".join(page.get_text() for page in doc)
    if ext == ".xlsx":
        from openpyxl import load_workbook

        wb = load_workbook(path, read_only=True, data_only=True)
        lines = []
        for ws in wb.worksheets:
            lines.append(f"# {ws.title}")
            for row in ws.iter_rows(values_only=True):
                cells = [str(c) for c in row if c is not None]
                if cells:
                    lines.append("\t".join(cells))
        wb.close()
        return "\n".join(lines)
    text = path.read_text(errors="ignore")
    if ext == ".csv":
        rows = list(csv.reader(io.StringIO(text)))
        return "\n".join("\t".join(r) for r in rows)
    if ext in (".html", ".htm"):
        text = re.sub(r"<script.*?</script>|<style.*?</style>", " ", text, flags=re.S | re.I)
        text = re.sub(r"<[^>]+>", " ", text)
    return text


def chunk(text: str, path: Path) -> list[tuple[int, str]]:
    header = str(path.name) + "\n"
    text = re.sub(r"[ \t]+", " ", text)
    paras = re.split(r"\n\s*\n|\n(?=\S)", text)
    out, buf, off, buf_off = [], "", 0, 0
    for p in paras:
        p = p.strip()
        if not p:
            off += len(p)
            continue
        if buf and len(buf) + len(p) > CHUNK_CHARS:
            if len(buf) >= MIN_CHUNK:
                out.append((buf_off, header + buf))
            buf, buf_off = "", off
        while len(p) > CHUNK_CHARS:  # pathological para: hard split
            out.append((off, header + p[:CHUNK_CHARS]))
            p = p[CHUNK_CHARS:]
            off += CHUNK_CHARS
        buf = f"{buf}\n{p}" if buf else p
        off += len(p)
    if len(buf) >= MIN_CHUNK:
        out.append((buf_off, header + buf))
    return out


def load_model():
    import torch
    from sentence_transformers import SentenceTransformer

    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    model = SentenceTransformer(MODEL_ID, device=device, model_kwargs={"torch_dtype": torch.bfloat16})
    return model


def cache_paths(cache: Path) -> tuple[Path, Path, Path]:
    cache.mkdir(parents=True, exist_ok=True)
    return cache / "index.npz", cache / "chunks.jsonl", cache / "meta.json"


def load_index(cache: Path) -> dict | None:
    npz_path, jsonl_path, meta_path = cache_paths(cache)
    if not (npz_path.exists() and jsonl_path.exists()):
        return None
    feats = np.load(npz_path)["feats"]
    rows = [json.loads(l) for l in jsonl_path.read_text().splitlines() if l]
    if len(rows) != len(feats):
        return None
    return {"rows": rows, "feats": feats}


def save_index(cache: Path, rows: list[dict], feats: np.ndarray) -> None:
    npz_path, jsonl_path, meta_path = cache_paths(cache)
    np.savez_compressed(npz_path, feats=feats.astype(np.float16))
    jsonl_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows))
    meta_path.write_text(json.dumps({"model": MODEL_ID, "n": len(rows), "dim": int(feats.shape[1])}))


def list_docs(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in EXTS)




def embed_todo(model, todo: list[str], cache: Path) -> np.ndarray:
    """Embed length-sorted, checkpoint every CKPT chunks, resume on same todo set."""
    CKPT = 2048
    sig = hashlib.sha1("\x00".join(todo).encode()).hexdigest()[:12]
    ck = cache / "embed-ckpt.npz"
    order = sorted(range(len(todo)), key=lambda i: -len(todo[i]))
    done = None
    if ck.exists():
        d = np.load(ck)
        if str(d["sig"]) == sig:
            done = d["feats"].astype(np.float32)
            print(f"resume checkpoint: {len(done)}/{len(todo)}", flush=True)
    parts = [done] if done is not None else []
    start = len(done) if done is not None else 0
    t0 = time.time()
    for i in range(start, len(todo), CKPT):
        batch = [todo[j] for j in order[i : i + CKPT]]
        embs = model.encode(batch, prompt=DOC_PROMPT, normalize_embeddings=True,
                            batch_size=BATCH).astype(np.float32)
        if not np.isfinite(embs).all():
            raise SystemExit(f"non-finite embeddings at {i} (dtype overflow?) — aborting, checkpoint untouched")
        parts.append(embs)
        feats = np.concatenate(parts)
        np.savez_compressed(ck, sig=sig, feats=feats.astype(np.float16))
        n = len(feats)
        rate = (n - start) / max(time.time() - t0, 1e-6)
        eta = (len(todo) - n) / max(rate, 1e-6)
        print(f"  {n}/{len(todo)}  {rate:.1f} chunks/s  ETA {eta / 60:.0f} min", flush=True)
    feats = np.concatenate(parts)
    ck.unlink(missing_ok=True)
    out = np.zeros_like(feats)
    out[order] = feats
    return out


def build_index(root: Path, cache: Path) -> dict:
    docs = list_docs(root)
    seen_hash: set[str] = set()
    uniq: list[Path] = []
    for p in docs:
        h = hashlib.sha1(p.read_bytes()).hexdigest()
        if h in seen_hash:
            continue
        seen_hash.add(h)
        uniq.append(p)
    print(f"{len(docs)} docs under {root} ({len(docs) - len(uniq)} exact duplicates skipped)", flush=True)
    docs = uniq
    prev = load_index(cache) or {"rows": [], "feats": np.zeros((0, 0), np.float16)}
    old: dict[str, list[int]] = {}
    for i, r in enumerate(prev["rows"]):
        old.setdefault(r["path"], []).append(i)

    rows, feat_refs, todo = [], [], []  # feat_refs: ("old", i) | ("new", i)
    t0 = time.time()
    n_new_chunks = 0
    for p in docs:
        mtime = p.stat().st_mtime
        cached = old.get(str(p))
        if cached and prev["rows"][cached[0]]["mtime"] == mtime:
            for i in cached:
                rows.append(prev["rows"][i])
                feat_refs.append(("old", i))
            continue
        try:
            text = extract(p)
        except Exception as e:
            print(f"skip {p}: {e}", flush=True)
            continue
        for off, c in chunk(text, p):
            rows.append({"path": str(p), "mtime": mtime, "off": off, "preview": c[:200]})
            feat_refs.append(("new", n_new_chunks))
            todo.append(c)
            n_new_chunks += 1
    print(f"extracted in {time.time() - t0:.1f}s: {len(rows)} chunks, to embed {len(todo)}", flush=True)

    new_feats = np.zeros((0, 0), np.float32)
    if todo:
        model = load_model()
        new_feats = embed_todo(model, todo, cache)

    dim = new_feats.shape[1] if new_feats.size else prev["feats"].shape[1]
    feats = np.zeros((len(rows), dim), np.float32)
    for j, (src, i) in enumerate(feat_refs):
        feats[j] = new_feats[i] if src == "new" else prev["feats"][i]
    save_index(cache, rows, feats)
    kb = (feats.shape[0] * feats.shape[1] * 2) / 1024
    print(f"index {len(rows)} chunks × {dim} — {kb:.0f} KB fp16", flush=True)
    return {"rows": rows, "feats": feats}


def query_index(index: dict, model, q: str, k: int) -> None:
    qv = model.encode([QUERY_PROMPT + q], normalize_embeddings=True)[0]
    scores = index["feats"].astype(np.float32) @ qv
    order = np.argsort(-scores)
    seen: dict[str, int] = {}
    shown = 0
    print(f"\n=== {q}")
    for i in order:
        r = index["rows"][int(i)]
        if seen.get(r["path"], 0) >= 2:  # max 2 chunks per file
            continue
        seen[r["path"]] = seen.get(r["path"], 0) + 1
        preview = " ".join(r["preview"].split())[:140]
        print(f"{scores[i]:+.3f}  {r['path']}  @{r['off']}\n        {preview}")
        shown += 1
        if shown >= k:
            break


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("cmd", choices=["index", "query"])
    p.add_argument("queries", nargs="*")
    p.add_argument("--root", type=Path, default=Path("tools/data/staging/gdrive"))
    p.add_argument("--cache", type=Path, default=Path("tools/data/seek/text"))
    p.add_argument("-k", type=int, default=8)
    a = p.parse_args(argv)

    if a.cmd == "index":
        build_index(a.root, a.cache)
        return 0
    index = load_index(a.cache)
    if index is None:
        raise SystemExit("no index; run: seek_text.py index")
    model = load_model()
    for q in a.queries:
        query_index(index, model, q, a.k)
    return 0


if __name__ == "__main__":
    sys.exit(main())
