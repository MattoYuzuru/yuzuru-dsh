#!/usr/bin/env python3
"""
Transplant a GigaAM-v4 E2E RNN-T fine-tune distributed as GGUF (transcribe.cpp / Hex)
into a local Hugging Face snapshot of ai-sage/GigaAM-v4 that our PyTorch/MPS sidecar can load.

Only the e2e prediction network + joint tensors are allowed to differ between the base GGUF and
the fine-tuned GGUF (the encoder must be bit-identical). For each changed tensor we apply
    W_new = W_fp32_base + (dequant(W_dev_gguf) - dequant(W_base_gguf))
so unchanged Q8_0 blocks keep the exact fp32 base weights. LSTM bias in GGUF is bias_ih + bias_hh,
so its delta is applied to bias_ih only (the sum is what the LSTM uses).

Output layout mirrors the HF hub cache so voice-whisper's catalog discovery works unchanged:
    <out-cache>/refs/rnnt -> <revision>
    <out-cache>/snapshots/<revision>/{config.json, model.safetensors, *.model, modeling_gigaam.py, ...}

Usage:
    python gigaam_dev_convert.py --base-gguf gigaam-v4-e2e-rnnt-Q8_0.gguf --dev-gguf GigaAM-Dev-Q8_0.gguf \
        --base-snapshot ~/.cache/huggingface/hub/models--ai-sage--GigaAM-v4/snapshots/<sha> \
        --out-cache ~/.dsh/speech-to-text/models/gigaam-dev --revision 102584fc3d286fb9bbfdffdec223141fe8000a2f
"""

import argparse
import hashlib
import json
import os
import shutil
import struct
import sys
import time

import numpy as np

GGML_TYPES = {0: ("F32", 1, 4), 1: ("F16", 1, 2), 8: ("Q8_0", 32, 34), 30: ("BF16", 1, 2)}
_VT = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}

PREFIX = "model.heads.e2e."
# GGUF tensor -> PyTorch state_dict key (verified: same orientation, LSTM gate order i,f,g,o).
TENSOR_MAP = {
    "pred.embed.weight": PREFIX + "decoder.embed.weight",
    "pred.lstm.0.Wx": PREFIX + "decoder.lstm.weight_ih_l0",
    "pred.lstm.0.Wh": PREFIX + "decoder.lstm.weight_hh_l0",
    "pred.lstm.0.bias": PREFIX + "decoder.lstm.bias_ih_l0",  # GGUF bias == bias_ih + bias_hh
    "joint.pred.weight": PREFIX + "joint.pred.weight",
    "joint.pred.bias": PREFIX + "joint.pred.bias",
    "joint.out.weight": PREFIX + "joint.joint_net.1.weight",
    "joint.out.bias": PREFIX + "joint.joint_net.1.bias",
    "joint.enc.weight": PREFIX + "joint.enc.weight",
    "joint.enc.bias": PREFIX + "joint.enc.bias",
}
ALLOWED_CHANGED = set(TENSOR_MAP)


class GGUF:
    """Minimal GGUF v2/v3 reader (metadata + F32/F16/BF16/Q8_0 tensors)."""

    def __init__(self, path):
        self.buf = np.memmap(path, dtype=np.uint8, mode="r")
        if bytes(self.buf[:4]) != b"GGUF":
            raise ValueError(f"{path}: not a GGUF file")
        self.off = 4
        self.version = self._read("<I")
        n_tensors, n_kv = self._read("<Q"), self._read("<Q")
        self.meta = {}
        for _ in range(n_kv):
            key = self._str()
            self.meta[key] = self._val(self._read("<I"))
        self.tensors = {}
        for _ in range(n_tensors):
            name = self._str()
            dims = [self._read("<Q") for _ in range(self._read("<I"))]
            self.tensors[name] = (dims, self._read("<I"), self._read("<Q"))
        align = int(self.meta.get("general.alignment", 32))
        self.data_off = (self.off + align - 1) // align * align

    def _read(self, fmt):
        n = struct.calcsize(fmt)
        value = struct.unpack(fmt, bytes(self.buf[self.off:self.off + n]))[0]
        self.off += n
        return value

    def _str(self):
        n = self._read("<Q")
        s = bytes(self.buf[self.off:self.off + n]).decode("utf-8", "replace")
        self.off += n
        return s

    def _val(self, t):
        if t in _VT:
            return self._read(_VT[t])
        if t == 8:
            return self._str()
        if t == 9:
            et, n = self._read("<I"), self._read("<Q")
            return [self._val(et) for _ in range(n)]
        raise ValueError(f"unknown GGUF kv type {t}")

    def raw(self, name):
        dims, t, o = self.tensors[name]
        if t not in GGML_TYPES:
            raise ValueError(f"unsupported ggml type {t} for {name}")
        _, block, block_bytes = GGML_TYPES[t]
        nbytes = int(np.prod(dims)) // block * block_bytes
        start = self.data_off + o
        return np.asarray(self.buf[start:start + nbytes])

    def tensor(self, name):
        dims, t, _ = self.tensors[name]
        kind = GGML_TYPES[t][0]
        r = self.raw(name)
        if kind == "F32":
            a = r.view(np.float32)
        elif kind == "F16":
            a = r.view(np.float16).astype(np.float32)
        elif kind == "BF16":
            a = (r.view(np.uint16).astype(np.uint32) << 16).view(np.float32)
        else:  # Q8_0: per 32 values -> fp16 scale + 32 x int8
            blk = r.reshape(-1, 34)
            scale = blk[:, :2].copy().view(np.float16).astype(np.float32)
            q = blk[:, 2:].copy().view(np.int8).astype(np.float32)
            a = (q * scale).reshape(-1)
        return a.reshape(list(reversed(dims))).astype(np.float32, copy=True)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-gguf", required=True)
    ap.add_argument("--dev-gguf", required=True)
    ap.add_argument("--base-snapshot", required=True)
    ap.add_argument("--out-cache", required=True)
    ap.add_argument("--revision", required=True, help="hex commit id used as snapshot dir name")
    ap.add_argument("--ref", default="rnnt")
    ap.add_argument("--source-repo", default="")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    from safetensors.numpy import load_file, save_file

    base_snap = os.path.expanduser(args.base_snapshot)
    out_cache = os.path.expanduser(args.out_cache)
    snap_out = os.path.join(out_cache, "snapshots", args.revision)
    if os.path.exists(snap_out) and not args.force:
        sys.exit(f"{snap_out} exists; pass --force to rebuild")

    base, dev = GGUF(args.base_gguf), GGUF(args.dev_gguf)
    if set(base.tensors) != set(dev.tensors):
        sys.exit("tensor sets differ between base and dev GGUF")
    meta_diff = [k for k in set(base.meta) | set(dev.meta) if str(base.meta.get(k)) != str(dev.meta.get(k))]
    if meta_diff:
        sys.exit(f"GGUF metadata differs (architecture/tokenizer change?): {meta_diff[:8]}")

    changed = []
    for name, (dims, t, _) in base.tensors.items():
        d_dims, d_t, _ = dev.tensors[name]
        if dims != d_dims or t != d_t or not np.array_equal(base.raw(name), dev.raw(name)):
            changed.append(name)
    unexpected = sorted(set(changed) - ALLOWED_CHANGED)
    if unexpected:
        sys.exit(f"refusing: tensors outside e2e prediction/joint changed: {unexpected[:10]}")
    if not changed:
        sys.exit("no tensor differs from base; nothing to transplant")

    sd = load_file(os.path.join(base_snap, "model.safetensors"))
    report = {}
    # Mapping sanity: base GGUF must be a quantization of exactly these fp32 tensors.
    for g, key in TENSOR_MAP.items():
        ref = sd[key]
        if g == "pred.lstm.0.bias":
            ref = sd[PREFIX + "decoder.lstm.bias_ih_l0"] + sd[PREFIX + "decoder.lstm.bias_hh_l0"]
        b = base.tensor(g)
        if b.shape != ref.shape:
            sys.exit(f"shape mismatch {g} {b.shape} vs {key} {ref.shape}")
        err = float(np.abs(b - ref).max() / (np.abs(ref).max() + 1e-12))
        if err > 0.01:
            sys.exit(f"mapping check failed for {g} -> {key}: rel max err {err:.4f}")

    for g in changed:
        key = TENSOR_MAP[g]
        delta = dev.tensor(g) - base.tensor(g)
        sd[key] = (sd[key] + delta).astype(np.float32)
        report[key] = {
            "gguf": g,
            "params": int(delta.size),
            "changedFraction": round(float((delta != 0).mean()), 4),
            "deltaRms": float(np.sqrt((delta ** 2).mean())),
            "relDeltaNorm": float(np.linalg.norm(delta) / (np.linalg.norm(sd[key] - delta) + 1e-12)),
        }

    tmp = snap_out + ".tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    for name in os.listdir(base_snap):
        if name == "model.safetensors":
            continue
        src = os.path.join(base_snap, name)
        if os.path.isfile(src):
            shutil.copyfile(src, os.path.join(tmp, name))
    provenance = {
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "method": "fp32 base + (dequant(dev Q8_0) - dequant(base Q8_0)) on changed e2e head tensors",
        "sourceRepo": args.source_repo,
        "revision": args.revision,
        "devGguf": {"file": os.path.basename(args.dev_gguf), "sha256": sha256(args.dev_gguf)},
        "baseGguf": {"file": os.path.basename(args.base_gguf), "sha256": sha256(args.base_gguf)},
        "baseSnapshot": base_snap,
        "changedTensors": report,
    }
    save_file(sd, os.path.join(tmp, "model.safetensors"), metadata={"format": "pt", "dsh.provenance": json.dumps({k: provenance[k] for k in ("sourceRepo", "revision", "devGguf")})})
    with open(os.path.join(tmp, "PROVENANCE.json"), "w") as f:
        json.dump(provenance, f, indent=2, ensure_ascii=False)
    shutil.rmtree(snap_out, ignore_errors=True)
    os.replace(tmp, snap_out)
    os.makedirs(os.path.join(out_cache, "refs"), exist_ok=True)
    with open(os.path.join(out_cache, "refs", args.ref), "w") as f:
        f.write(args.revision)
    print(json.dumps({"ok": True, "snapshot": snap_out, "changed": report}, indent=2))


if __name__ == "__main__":
    main()
