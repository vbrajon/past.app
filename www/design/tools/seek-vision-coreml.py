#!/usr/bin/env python3
"""SigLIP2 vision tower → Core ML, for the shells' background indexer (ios/Drive/Index.swift).

    uv run --python 3.12 --with torch --with transformers --with coremltools --with pillow --with numpy tools/seek-vision-coreml.py

Same model as seek.js (MODEL there is the ONNX mirror of this checkpoint): the vectors it writes to s/ chunks
must rank against the text tower the page runs, so the export is checked for cosine parity against the stock
PyTorch tower on random and real inputs. Preprocessing is baked in: the model takes a 384×384 RGB image (any
aspect, squashed — SigLIP resizes without cropping) and scales it to [-1, 1] (mean 0.5, std 0.5).

Output: ios/Drive/SeekVision.mlpackage — fp16 weights, ~180 MB; pooler_output [1, 768] as `vec`.
"""
import numpy as np
import torch
import coremltools as ct
from pathlib import Path
from PIL import Image
from transformers import SiglipVisionModel, AutoImageProcessor

MODEL = "google/siglip2-base-patch16-384"
OUT = Path("ios/Drive/SeekVision.mlpackage")
SIZE = 384

model = SiglipVisionModel.from_pretrained(MODEL, attn_implementation="eager").eval()
proc = AutoImageProcessor.from_pretrained(MODEL)
assert (proc.size["height"], proc.size["width"]) == (SIZE, SIZE) and tuple(proc.image_mean) == (0.5,) * 3 and tuple(proc.image_std) == (0.5,) * 3, proc


class Tower(torch.nn.Module):
    """embeddings → encoder → post-LN → attention-pooling head, the head spelled out: nn.MultiheadAttention traces
    shape→int casts coremltools cannot convert. Checked below against the stock pooler_output (cos = 1)."""

    def __init__(self, m):
        super().__init__()
        vm = m.vision_model
        self.embeddings, self.encoder, self.post = vm.embeddings, vm.encoder, vm.post_layernorm
        h = vm.head
        self.probe, self.attn, self.ln, self.mlp = h.probe, h.attention, h.layernorm, h.mlp
        self.heads, self.d = m.config.num_attention_heads, m.config.hidden_size

    def forward(self, pixel_values):
        x = self.post(self.encoder(inputs_embeds=self.embeddings(pixel_values))[0])  # [1, 576, 768]
        d = self.d # a constant: x.shape[-1] traces to a size→int cast coremltools rejects
        w, b = self.attn.in_proj_weight, self.attn.in_proj_bias
        q = torch.nn.functional.linear(self.probe, w[:d], b[:d])  # [1, 1, 768]
        k = torch.nn.functional.linear(x, w[d:2 * d], b[d:2 * d])
        v = torch.nn.functional.linear(x, w[2 * d:], b[2 * d:])
        hd = d // self.heads
        q = q.view(1, 1, self.heads, hd).transpose(1, 2)  # [1, H, 1, hd]
        k = k.view(1, -1, self.heads, hd).transpose(1, 2)  # [1, H, 576, hd]
        v = v.view(1, -1, self.heads, hd).transpose(1, 2)
        a = torch.softmax(q @ k.transpose(-1, -2) / (hd ** 0.5), dim=-1) @ v  # [1, H, 1, hd]
        pooled = self.attn.out_proj(a.transpose(1, 2).reshape(1, 1, d))
        return (pooled + self.mlp(self.ln(pooled)))[:, 0]


tower = Tower(model).eval()
with torch.no_grad():
    probe = torch.rand(1, 3, SIZE, SIZE) * 2 - 1
    ref = model(pixel_values=probe).pooler_output
    got = tower(probe)
    c0 = torch.nn.functional.cosine_similarity(ref, got).item()
print(f"hand-written head vs stock pooler: cos={c0:.6f}")
assert c0 > 0.9999, "head rewrite diverges"
example = torch.rand(1, 3, SIZE, SIZE) * 2 - 1
traced = torch.jit.trace(tower, example)

mlmodel = ct.convert(
    traced,
    inputs=[ct.ImageType(name="image", shape=(1, 3, SIZE, SIZE), color_layout=ct.colorlayout.RGB, scale=1 / 127.5, bias=[-1, -1, -1])],
    outputs=[ct.TensorType(name="vec")],
    minimum_deployment_target=ct.target.iOS18,
    compute_precision=ct.precision.FLOAT16,
    convert_to="mlprogram",
)
mlmodel.short_description = f"{MODEL} vision tower, pooled (768). Input: RGB 384×384, squashed."
mlmodel.save(str(OUT))
print(f"saved {OUT}")


# ---- parity: Core ML (fp16, image input) vs stock torch (f32) ----
def coreml_vec(img: Image.Image) -> np.ndarray:
    return np.asarray(mlmodel.predict({"image": img.resize((SIZE, SIZE), Image.BILINEAR)})["vec"], dtype=np.float32).reshape(-1)


def torch_vec(img: Image.Image) -> np.ndarray:
    with torch.no_grad():
        return tower(proc(images=img, return_tensors="pt")["pixel_values"]).numpy().reshape(-1)


def cos(a, b):
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))


rng = np.random.default_rng(0)
cs = []
for seed in range(3):
    arr = rng.integers(0, 256, (SIZE, SIZE, 3), dtype=np.uint8)
    img = Image.fromarray(arr)
    cs.append(cos(coreml_vec(img), torch_vec(img)))
shots = sorted(Path("tools/data/shots").glob("*.jpg"))[:8] if Path("tools/data/shots").exists() else []
for p in shots:
    img = Image.open(p).convert("RGB")
    cs.append(cos(coreml_vec(img), torch_vec(img)))
print(f"coreml vs torch cos: min={min(cs):.4f} mean={sum(cs) / len(cs):.4f} over {len(cs)} images ({len(shots)} real)")
assert min(cs) > 0.99, "Core ML tower diverges from stock"
print("done")
