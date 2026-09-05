#!/usr/bin/env python3
"""Split SigLIP2 text tower for phone-sized inference.

The 256k-vocab embedding matrix is a lookup table, not compute: ship it as a
flat int8 file read row-by-row from OPFS (~100 KB per query), and export ONLY
the transformer encoder (+pos-embed, final norm, last-token pooling, head) to
ONNX int8 (~87 MB). Peak RAM on load drops ~3x vs the stock 283 MB tower.

Outputs in tools/data/seek/split384/:
  seek-text-encoder.onnx           int8 encoder (wasm path), embeds [b,64,768] f32 -> [b,768]
  seek-text-encoder-f32.onnx       f32 export intermediate (eager attention)
  seek-text-encoder-sdpa-f32.onnx  f32 export, SDPA attention - fp16 source
  seek-text-encoder-fp16.onnx      fp16 encoder (WebGPU path)
  tok-embed.i8                     vocab x 768 int8 (per-row symmetric quant)
  tok-embed-scale.f32              vocab float32 scales
  meta.json                        {model, vocab, dim, seq}
"""
import json
from pathlib import Path

import numpy as np
import torch
from transformers import SiglipTextModel

MODEL = "google/siglip2-base-patch16-384"
SEQ = 64
OUT = Path("tools/data/seek/split384")
OUT.mkdir(parents=True, exist_ok=True)

model = SiglipTextModel.from_pretrained(MODEL, attn_implementation="eager").eval()
tm = getattr(model, "text_model", model)
dim = tm.config.hidden_size
vocab = tm.embeddings.token_embedding.num_embeddings
print(f"text tower: vocab={vocab} dim={dim}")

# ---- embedding matrix -> int8 per-row + f32 scales ----
W = tm.embeddings.token_embedding.weight.detach().to(torch.float32).numpy()
scale = np.maximum(np.abs(W).max(axis=1), 1e-8) / 127.0
Wq = np.clip(np.round(W / scale[:, None]), -127, 127).astype(np.int8)
Wq.tofile(OUT / "tok-embed.i8")
scale.astype(np.float32).tofile(OUT / "tok-embed-scale.f32")
print(f"embeddings: {Wq.nbytes / 1e6:.1f} MB int8 + {scale.nbytes / 1e6:.1f} MB scales")


class Encoder(torch.nn.Module):
    """Everything after the token lookup; position embedding baked in."""

    def __init__(self, tm):
        super().__init__()
        self.pos = tm.embeddings.position_embedding.weight[:SEQ].detach().clone()
        self.encoder = tm.encoder
        self.final_norm = tm.final_layer_norm
        self.head = tm.head

    def forward(self, embeds):  # [1, SEQ, dim] float32 token embeddings
        x = embeds + self.pos
        x = self.encoder(inputs_embeds=x).last_hidden_state
        x = self.final_norm(x)
        return self.head(x[:, -1, :])  # SigLIP pools the last token


enc = Encoder(tm).eval()

# ---- fidelity check BEFORE quantization: wrapper == stock model ----
tok = torch.randint(0, vocab, (1, SEQ))
with torch.no_grad():
    ref = model(input_ids=tok).pooler_output
    deq = torch.from_numpy((Wq[tok.numpy()[0]].astype(np.float32) * scale[tok.numpy()[0], None])).unsqueeze(0)
    got = enc(deq)
cos = torch.nn.functional.cosine_similarity(ref, got).item()
print(f"wrapper+int8-embeds vs stock: cos={cos:.5f}")
assert cos > 0.995, "split tower diverges from stock model"

fp32_path = OUT / "seek-text-encoder-f32.onnx"
torch.onnx.export(
    enc, (torch.zeros(1, SEQ, dim),), str(fp32_path),
    input_names=["embeds"], output_names=["vec"], opset_version=17, dynamo=False, dynamic_axes={"embeds": {0: "b"}, "vec": {0: "b"}},
)

from onnxruntime.quantization import QuantType, quantize_dynamic

q_path = OUT / "seek-text-encoder.onnx"
quantize_dynamic(str(fp32_path), str(q_path), weight_type=QuantType.QInt8)
print(f"encoder onnx: f32 {fp32_path.stat().st_size / 1e6:.1f} MB -> int8 {q_path.stat().st_size / 1e6:.1f} MB")

# ---- final fidelity: ORT int8 graph vs stock, on real-ish ids ----
import onnxruntime as ort

sess = ort.InferenceSession(str(q_path), providers=["CPUExecutionProvider"])
cs = []
for seed in range(5):
    rng = np.random.default_rng(seed)
    ids = rng.integers(0, vocab, (1, SEQ))
    deq = (Wq[ids[0]].astype(np.float32) * scale[ids[0], None])[None]
    out = sess.run(None, {"embeds": deq.astype(np.float32)})[0]
    with torch.no_grad():
        ref = model(input_ids=torch.from_numpy(ids)).pooler_output.numpy()
    c = float((out @ ref.T).item() / (np.linalg.norm(out) * np.linalg.norm(ref)))
    cs.append(c)
print(f"int8 ORT vs stock cos: min={min(cs):.4f} mean={sum(cs)/len(cs):.4f}")

# ---- batch=3 gate: the client sends its 3 query templates in ONE forward ----
# (a pre-b3 static-batch graph shipped once and stranded clients: never again)
def gate_batch3(s, label):
    rng = np.random.default_rng(7)
    ids = rng.integers(0, vocab, (3, SEQ))
    deq = (Wq[ids].astype(np.float32) * scale[ids][..., None])
    out = s.run(None, {"embeds": deq.astype(np.float32)})[0]
    assert out.shape == (3, dim), f"{label}: batch-3 output {out.shape}"
    with torch.no_grad():
        ref = model(input_ids=torch.from_numpy(ids)).pooler_output.numpy()
    cs = [(out[i] @ ref[i]).item() / (np.linalg.norm(out[i]) * np.linalg.norm(ref[i])).item() for i in range(3)]
    print(f"{label} batch-3 vs stock cos: min={min(cs):.4f}")
    assert min(cs) > 0.99, f"{label}: batch-3 diverges"

gate_batch3(sess, "int8")

# ---- SDPA re-export -> fp16 (WebGPU path) ----
# The eager-attention graph inserts Casts that break float16 conversion
# (mixed-type islands); SDPA exports a clean graph. keep_io_types: f32 in/out.
sdpa = SiglipTextModel.from_pretrained(MODEL, attn_implementation="sdpa").eval()
enc_sdpa = Encoder(getattr(sdpa, "text_model", sdpa)).eval()
sdpa_path = OUT / "seek-text-encoder-sdpa-f32.onnx"
torch.onnx.export(
    enc_sdpa, (torch.zeros(1, SEQ, dim),), str(sdpa_path),
    input_names=["embeds"], output_names=["vec"], opset_version=17, dynamo=False, dynamic_axes={"embeds": {0: "b"}, "vec": {0: "b"}},
)
import onnx
from onnxconverter_common import float16

fp16_path = OUT / "seek-text-encoder-fp16.onnx"
onnx.save(float16.convert_float_to_float16(onnx.load(str(sdpa_path)), keep_io_types=True), str(fp16_path))
s16 = ort.InferenceSession(str(fp16_path), providers=["CPUExecutionProvider"])
cs16 = []
for seed in range(5):
    rng = np.random.default_rng(seed)
    ids = rng.integers(0, vocab, (1, SEQ))
    deq = (Wq[ids[0]].astype(np.float32) * scale[ids[0], None])[None]
    with torch.no_grad():
        ref = model(input_ids=torch.from_numpy(ids)).pooler_output.numpy()
    got = s16.run(None, {"embeds": deq})[0]
    cs16.append((ref @ got.T).item() / (np.linalg.norm(ref) * np.linalg.norm(got)).item())
print(f"fp16 ORT vs stock cos: min={min(cs16):.4f} mean={sum(cs16)/len(cs16):.4f}")
gate_batch3(s16, "fp16")
print(f"fp16: {fp16_path.stat().st_size / 1e6:.1f} MB")
(OUT / "meta.json").write_text(json.dumps({"model": MODEL, "vocab": int(vocab), "dim": int(dim), "seq": SEQ}))
print("done")
