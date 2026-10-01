#!/usr/bin/env python3
"""The words a photo can be said to look like: ~2k nouns and scenes, embedded once with the search's own templates,
shipped beside the model as `seek-words-384-<n>.bin` (seek.js WORDS, `tags`: SigLIP's sigmoid over cosine says which fit).

  cd www/design && uv run tools/seek-words.py                      # tools/data/seek/split384/seek-words-384-<n>.bin
  wrangler r2 object put seek-models/seek-words-384-<n>.bin --file tools/data/seek/split384/seek-words-384-<n>.bin --remote

Sources (fetched into tools/data/seek/words/): Open Images boxable classes, Places365, SUN397, ImageNet-1k simple
labels, Food-101, plus the hand list below (events, sports, everyday scenes, documents). Kinetics actions were
measured and dropped: "jaywalking" and "busking" sat in the top-5 of every street photo. Format: seek.js
packIndex v2 ("SEK2"), vpp = 3 — one int8 row per template, the words as ids; the client takes the max over the
three like a query (floatScores).
"""
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["torch", "transformers>=4.49", "numpy", "sentencepiece", "protobuf"]
# ///
from __future__ import annotations

import csv
import io
import json
import re
import struct
import time
import urllib.request
from pathlib import Path

import numpy as np
import torch
from transformers import AutoModel, AutoTokenizer

MODEL = "google/siglip2-base-patch16-384"
MODEL_TAG = "onnx-community/siglip2-base-patch16-384-ONNX"  # seek.js MODEL: the gate unpackIndex checks
TEMPLATES = [lambda q: q, lambda q: f"a photo of {q}", lambda q: f"une photo avec {q}"]  # seek.js TEMPLATES, same order
SEQ, DIM = 64, 768
OUT = Path("tools/data/seek/split384")  # seek-words-384-<n>.bin: a rebuilt vocabulary is a new name (the worker keeps the old by its name; seek.js WORDS names the one it reads)
SRC = Path("tools/data/seek/words")
SOURCES = {
    "oi.csv": "https://storage.googleapis.com/openimages/v7/oidv7-class-descriptions-boxable.csv",
    "places365.txt": "https://raw.githubusercontent.com/CSAILVision/places365/master/categories_places365.txt",
    "in1k.json": "https://raw.githubusercontent.com/anishathalye/imagenet-simple-labels/master/imagenet-simple-labels.json",
    "mmpretrain.py": "https://raw.githubusercontent.com/open-mmlab/mmpretrain/main/mmpretrain/datasets/categories.py",
}
HAND = """wedding, birthday party, birthday cake, christmas tree, christmas dinner, new year's eve, halloween costume, easter eggs, graduation, baptism,
family dinner, picnic, barbecue, camping, hiking, road trip, ski holiday, concert, music festival, parade, fireworks, zoo, aquarium, theme park,
playground, classroom, office, meeting, home office, kitchen, living room, bedroom, bathroom, garden, balcony, terrace, selfie, group photo,
portrait, family portrait, baby, toddler, child, teenager, couple, newborn, pregnant woman, grandparents, friends, pet, sunset, sunrise,
night sky, stars, full moon, rainbow, snow, rain, fog, autumn leaves, cherry blossom, mountains, lake, river, sea, beach, forest, desert,
city skyline, old town, castle, church, cathedral, mosque, temple, bridge, train, airplane window, airport, car, bicycle, motorcycle, boat,
sailing, surfing, skiing, snowboarding, running, cycling, football match, basketball game, tennis, golf, yoga, gym, swimming, scuba diving,
boxing, martial arts, climbing, skateboarding, dancing, marathon, race, horse riding, fishing, kayak, hot air balloon,
screenshot, document, receipt, menu, whiteboard, business card, id card, passport, ticket, handwritten note, book page, chart, map, meme,
text message, qr code, breakfast, lunch, dinner, dessert, coffee, wine, beer, cocktail, restaurant, cafe, bar, street food, market, shopping,
souvenir, hotel room, swimming pool, spa, aerial view, black and white photo, painting, drawing, sculpture, graffiti, street art, poster,
sign, license plate, flowers, bouquet, christmas lights, candle, fireplace, tent, campfire, waterfall, cliff, island, harbor, lighthouse,
vineyard, farm, skyscraper, construction site, ruins, fountain, statue, monument, stadium, cinema, theater, library, bookstore, hospital,
dentist, school, university, wedding dress, suit and tie, costume, mask, tattoo, haircut"""


def fetch(name: str) -> str:
    p = SRC / name
    if not p.exists():
        SRC.mkdir(parents=True, exist_ok=True)
        p.write_bytes(urllib.request.urlopen(SOURCES[name], timeout=60).read())
    return p.read_text()


def block(src: str, name: str) -> list[str]:
    m = re.search(name + r"_CATEGORIES = \((.*?)\)\n", src, re.S)
    return re.findall(r"'([^']+)'", m.group(1)) if m else []


def vocabulary() -> list[str]:
    raw: list[str] = []
    raw += [r["DisplayName"] for r in csv.DictReader(io.StringIO(fetch("oi.csv")))]
    # A scene taxonomy qualifies its heads ("temple/east_asia", "market/outdoor"): the head is the word, the rest is
    # the dataset's — "temple east asia" read as a tag misled, and as a query filtered on Malaysia.
    scene = lambda s: s.split("/")[0].replace("_", " ")
    raw += [scene(l.split()[0][3:]) for l in fetch("places365.txt").splitlines() if l.strip()]
    raw += json.loads(fetch("in1k.json"))
    mm = fetch("mmpretrain.py")
    raw += [w.replace("_", " ") for w in block(mm, "FOOD101")]
    raw += [scene(w) for w in block(mm, "SUN397")]
    raw += [w.strip() for w in HAND.replace("\n", " ").split(",")]
    words: list[str] = []
    seen: set[str] = set()
    for w in raw:
        w = re.sub(r"\s+", " ", w.lower().strip())
        if w and w not in seen:
            seen.add(w)
            words.append(w)
    # A plural beside its singular says the same thing twice ("sunglass", "sunglasses"): the longer form stays.
    return [w for w in words if not (w + "s" in seen or w + "es" in seen)]


def quantize(v: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    v = v / np.linalg.norm(v, axis=1, keepdims=True)
    s = np.abs(v).max(axis=1) / 127
    return np.clip(np.round(v / s[:, None]), -127, 127).astype(np.int8), s.astype(np.float32)


def main() -> None:
    words = vocabulary()
    tok = AutoTokenizer.from_pretrained(MODEL)
    model = AutoModel.from_pretrained(MODEL).eval()
    print(f"{len(words)} words · logit scale {model.logit_scale.exp().item():.2f} bias {model.logit_bias.item():.2f} (seek.js LOGIT)")
    t0 = time.time()
    rows = np.zeros((len(words) * len(TEMPLATES), DIM), dtype=np.float32)  # word-major: the 3 templates of a word are its 3 views
    with torch.no_grad():
        for ti, t in enumerate(TEMPLATES):
            for i in range(0, len(words), 128):
                enc = tok([t(w) for w in words[i : i + 128]], padding="max_length", truncation=True, max_length=SEQ, return_tensors="pt")
                f = model.get_text_features(**enc)
                f = getattr(f, "pooler_output", f).numpy()
                rows[np.arange(i, i + len(f)) * len(TEMPLATES) + ti] = f
    print(f"embedded in {time.time() - t0:.0f} s")
    flat, scales = quantize(rows)
    head = json.dumps({"model": MODEL_TAG, "dim": DIM, "quant": "i8", "vis": "f32", "vpp": len(TEMPLATES), "version": "", "ids": words}, separators=(",", ":")).encode()
    out = OUT / f"seek-words-384-{len(words)}.bin"
    OUT.mkdir(parents=True, exist_ok=True)
    out.write_bytes(b"SEK2" + struct.pack("<I", len(head)) + head + flat.tobytes() + scales.tobytes())
    print(f"{out} · {out.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
