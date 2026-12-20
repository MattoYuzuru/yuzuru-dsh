#!/usr/bin/env python3
"""
Loopback-only HTTP sidecar for MLX Parakeet / Fluid Speech Pro models.
Supports:
  - mlx-audio fast greedy decoding (moondream/parakeet-ultra, FluidVoice-Labs/fluid-speech-pro-mlx)
  - parakeet-mlx greedy & beam+boost.words decoding (mlx-community/parakeet-tdt-0.6b-v3 AND moondream/parakeet-ultra via HF weight remapping)
"""

import argparse
import base64
import gc
import hmac
import json
import os
import re
import signal
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

TOKEN = os.environ.get("DSH_STT_TOKEN", "").strip()

STATE = {
    "model": None,
    "backend": None,
    "hf_repo": None,
    "snapshot_dir": None,
    "model_id": None,
}


def _start_parent_watchdog(parent_pid: int):
    if not parent_pid or parent_pid <= 1:
        return

    def _watch():
        while True:
            time.sleep(1.5)
            try:
                if os.getppid() != parent_pid:
                    os._exit(0)
                os.kill(parent_pid, 0)
            except ProcessLookupError:
                os._exit(0)
            except PermissionError:
                pass
            except Exception:
                pass

    t = threading.Thread(target=_watch, name="dsh-parent-watchdog", daemon=True)
    t.start()


def _map_hf_ultra_weight_name(name: str) -> str:
    for old, new in (
        ("encoder.subsampling.layers.", "encoder.pre_encode.conv."),
        ("encoder.subsampling.linear", "encoder.pre_encode.out"),
        (".conv.norm.", ".conv.batch_norm."),
        (".self_attn.q_proj", ".self_attn.linear_q"),
        (".self_attn.k_proj", ".self_attn.linear_k"),
        (".self_attn.v_proj", ".self_attn.linear_v"),
        (".self_attn.o_proj", ".self_attn.linear_out"),
        (".self_attn.relative_k_proj", ".self_attn.linear_pos"),
        (".self_attn.bias_u", ".self_attn.pos_bias_u"),
        (".self_attn.bias_v", ".self_attn.pos_bias_v"),
        ("decoder.embedding.", "decoder.prediction.embed."),
        ("decoder.decoder_projector.", "joint.pred."),
        ("encoder_projector.", "joint.enc."),
        ("joint.head.", "joint.joint_net.2."),
    ):
        name = name.replace(old, new)
    match = re.fullmatch(r"decoder\.lstm\.weight_(ih|hh)_l(\d+)", name)
    if match:
        weight = "Wx" if match[1] == "ih" else "Wh"
        name = f"decoder.prediction.dec_rnn.lstm.{match[2]}.{weight}"
    match_b = re.fullmatch(r"decoder\.lstm\.bias_(ih|hh)_l(\d+)", name)
    if match_b:
        name = f"decoder.prediction.dec_rnn.lstm.{match_b[2]}.bias"
    return name


def _load_ultra_in_parakeet_mlx(hf_repo: str, snapshot_dir=None, local_files_only: bool = True):
    """Loads HF-format moondream/parakeet-ultra into parakeet_mlx.ParakeetTDT so boost.words works."""
    import mlx.core as mx
    from dacite import from_dict
    from huggingface_hub import snapshot_download
    from mlx.utils import tree_flatten, tree_unflatten
    from parakeet_mlx.parakeet import ParakeetTDT, ParakeetTDTArgs

    if isinstance(snapshot_dir, str) and snapshot_dir and os.path.isdir(snapshot_dir) and os.path.isfile(os.path.join(snapshot_dir, "config.json")):
        snap = Path(snapshot_dir)
    else:
        snap = Path(snapshot_download(
            hf_repo,
            allow_patterns=["config.json", "tokenizer.json", "model.safetensors"],
            local_files_only=local_files_only,
        ))
    config = json.loads((snap / "config.json").read_text())
    tok_data = json.loads((snap / "tokenizer.json").read_text())
    vocab_map = tok_data["model"]["vocab"]
    blank_id = config["blank_token_id"]
    vocabulary = [piece for piece, _ in sorted(vocab_map.items(), key=lambda pair: pair[1]) if _ < blank_id]

    enc = config["encoder_config"]
    durations = list(config["durations"])
    dec_hidden = config["decoder_hidden_size"]
    args = from_dict(
        ParakeetTDTArgs,
        {
            "preprocessor": {
                "sample_rate": 16000,
                "normalize": "per_feature",
                "window_size": 0.025,
                "window_stride": 0.01,
                "window": "hann",
                "features": enc["num_mel_bins"],
                "n_fft": 512,
                "dither": 0.0,
                "pad_to": 0,
                "pad_value": 0.0,
            },
            "encoder": {
                "feat_in": enc["num_mel_bins"],
                "n_layers": enc["num_hidden_layers"],
                "d_model": enc["hidden_size"],
                "n_heads": enc["num_attention_heads"],
                "ff_expansion_factor": enc["intermediate_size"] // enc["hidden_size"],
                "subsampling_factor": enc["subsampling_factor"],
                "self_attention_model": "rel_pos",
                "subsampling": "dw_striding",
                "conv_kernel_size": enc["conv_kernel_size"],
                "subsampling_conv_channels": enc["subsampling_conv_channels"],
                "pos_emb_max_len": enc.get("max_position_embeddings", 5000),
                "causal_downsampling": False,
                "use_bias": enc.get("attention_bias", False),
                "xscaling": enc.get("scale_input", False),
                "subsampling_conv_chunking_factor": 1,
                "att_context_size": [-1, -1],
            },
            "decoder": {
                "blank_as_pad": True,
                "vocab_size": len(vocabulary),
                "prednet": {
                    "pred_hidden": dec_hidden,
                    "pred_rnn_layers": config["num_decoder_layers"],
                },
            },
            "joint": {
                "num_classes": len(vocabulary),
                "vocabulary": vocabulary,
                "num_extra_outputs": len(durations),
                "jointnet": {
                    "joint_hidden": dec_hidden,
                    "activation": config.get("hidden_act", "relu"),
                    "encoder_hidden": enc["hidden_size"],
                    "pred_hidden": dec_hidden,
                },
            },
            "decoding": {
                "model_type": "tdt",
                "durations": durations,
                "greedy": {"max_symbols": config.get("max_symbols_per_step", 10)},
            },
        },
    )
    model = ParakeetTDT(args)
    raw_weights = mx.load(str(snap / "model.safetensors"))
    expected = dict(tree_flatten(model.parameters()))
    mapped = {}
    lstm_bias_acc = {}
    for k, v in raw_weights.items():
        if k.startswith("vad_head."):
            continue
        m_bias = re.fullmatch(r"decoder\.lstm\.bias_(ih|hh)_l(\d+)", k)
        if m_bias:
            layer_key = f"decoder.prediction.dec_rnn.lstm.{m_bias[2]}.bias"
            lstm_bias_acc[layer_key] = lstm_bias_acc.get(layer_key, 0) + v
            continue
        nk = _map_hf_ultra_weight_name(k)
        if nk in expected:
            arr = v
            if arr.ndim == 4 and expected[nk].ndim == 4 and arr.shape != expected[nk].shape:
                arr = mx.transpose(arr, (0, 2, 3, 1))
            elif arr.ndim == 3 and expected[nk].ndim == 3 and arr.shape != expected[nk].shape:
                arr = mx.transpose(arr, (0, 2, 1))
            mapped[nk] = arr.astype(mx.bfloat16)
    for lk, bv in lstm_bias_acc.items():
        if lk in expected:
            mapped[lk] = bv.astype(mx.bfloat16)
    model.update(tree_unflatten(list(mapped.items())))
    model.eval()
    return model


def unload_model():
    STATE["model"] = None
    STATE["backend"] = None
    STATE["hf_repo"] = None
    STATE["snapshot_dir"] = None
    STATE["model_id"] = None
    gc.collect()
    try:
        import mlx.core as mx
        mx.clear_cache()
    except Exception:
        pass


def load_model(req: dict):
    hf_repo = req.get("hfRepo")
    snapshot_dir = req.get("snapshotDir")
    local_files_only = bool(req.get("localFilesOnly", True))
    backend = req.get("backend") or "mlx-audio"
    model_id = req.get("modelId") or hf_repo
    if not hf_repo and not snapshot_dir:
        raise ValueError("hfRepo or snapshotDir is required")

    use_local_snap = (
        isinstance(snapshot_dir, str)
        and bool(snapshot_dir)
        and os.path.isdir(snapshot_dir)
        and os.path.isfile(os.path.join(snapshot_dir, "config.json"))
    )
    target_source = snapshot_dir if use_local_snap else hf_repo
    if STATE["model"] is not None and STATE["hf_repo"] == hf_repo and STATE["backend"] == backend and STATE["snapshot_dir"] == (snapshot_dir if use_local_snap else None):
        return {"ok": True, "model": model_id, "cached": True}

    unload_model()
    t0 = time.time()
    if local_files_only:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
    if backend == "mlx-audio":
        from mlx_audio.stt.utils import load
        model = load(target_source)
    elif backend == "parakeet-mlx":
        from parakeet_mlx import from_pretrained
        model = from_pretrained(target_source)
    elif backend == "parakeet-mlx-ultra":
        model = _load_ultra_in_parakeet_mlx(hf_repo, snapshot_dir=snapshot_dir if use_local_snap else None, local_files_only=local_files_only)
    else:
        raise ValueError(f"Unsupported MLX backend: {backend}")

    STATE["model"] = model
    STATE["backend"] = backend
    STATE["hf_repo"] = hf_repo
    STATE["snapshot_dir"] = snapshot_dir if use_local_snap else None
    STATE["model_id"] = model_id
    return {"ok": True, "model": model_id, "backend": backend, "offline": local_files_only, "loadSeconds": round(time.time() - t0, 3)}


def transcribe_audio(req: dict):
    model = STATE["model"]
    backend = STATE["backend"]
    if model is None:
        raise RuntimeError("No model loaded; call /load first")
    audio_b64 = req.get("audioBase64")
    if not audio_b64:
        raise ValueError("audioBase64 is required")
    wav_bytes = base64.b64decode(audio_b64)
    decode_mode = req.get("decodeMode") or "greedy"
    max_hints = max(1, min(1000, int(req.get("maxHints") or 48)))
    hints = [str(h).strip() for h in (req.get("hints") or []) if str(h).strip()][:max_hints]
    boost_weight = float(req.get("boostWeight") or 2.0)
    boost_weight = max(0.2, min(5.0, boost_weight))
    beam_size = max(2, min(8, int(req.get("beamSize") or 4)))
    clean_mode = bool(req.get("cleanMode", False))

    t0 = time.time()
    tmp_dir = tempfile.mkdtemp(prefix="dsh-mlx-")
    os.chmod(tmp_dir, 0o700)
    wav_path = os.path.join(tmp_dir, "input.wav")
    try:
        with open(wav_path, "wb") as f:
            f.write(wav_bytes)
        os.chmod(wav_path, 0o600)

        if backend == "mlx-audio":
            kwargs = {}
            if clean_mode and "fluid" in (STATE["hf_repo"] or "").lower():
                kwargs["clean_mode"] = True
            result = model.generate(wav_path, **kwargs)
            text = getattr(result, "text", str(result)).strip()
            meta = {"backend": "mlx-audio", "decodeMode": "greedy", "cleanMode": bool(kwargs.get("clean_mode"))}
        else:
            from parakeet_mlx import Beam, DecodingConfig, Greedy, boost
            if decode_mode == "beam-boost" and hints:
                weights = {term: boost_weight for term in hints}
                booster = boost.lift(boost.words(weights), model.vocabulary)
                cfg = DecodingConfig(decoding=Beam(beam_size=beam_size, booster=booster))
                meta = {"backend": backend, "decodeMode": "beam-boost", "beamSize": beam_size, "boostWeight": boost_weight, "terms": len(weights)}
            else:
                cfg = DecodingConfig(decoding=Greedy())
                meta = {"backend": backend, "decodeMode": "greedy"}
            result = model.transcribe(wav_path, decoding_config=cfg)
            text = getattr(result, "text", str(result)).strip()
    finally:
        try:
            os.remove(wav_path)
        except OSError:
            pass
        try:
            os.rmdir(tmp_dir)
        except OSError:
            pass

    return {"ok": True, "text": text, "inferenceSeconds": round(time.time() - t0, 3), "meta": meta}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return  # Keep stdout/stderr quiet so no user transcripts leak to logs.

    def _check_auth(self):
        if not TOKEN:
            self._send(401, {"ok": False, "error": "Unauthorized"})
            return False
        auth = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        if not hmac.compare_digest(auth, expected):
            self._send(401, {"ok": False, "error": "Unauthorized"})
            return False
        return True

    def _send(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 32 * 1024 * 1024:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        if not self._check_auth():
            return
        if self.path == "/health":
            self._send(200, {"ok": True, "model": STATE["model_id"], "backend": STATE["backend"]})
            return
        self._send(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        if not self._check_auth():
            return
        try:
            req = self._read_json()
            if self.path == "/load":
                self._send(200, load_model(req))
            elif self.path == "/transcribe":
                self._send(200, transcribe_audio(req))
            elif self.path == "/unload":
                unload_model()
                self._send(200, {"ok": True})
            else:
                self._send(404, {"ok": False, "error": "Not found"})
        except Exception as exc:
            self._send(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:240]})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--parent-pid", type=int, default=int(os.environ.get("DSH_PARENT_PID", "0") or 0))
    args = parser.parse_args()
    if not TOKEN:
        sys.exit("DSH_STT_TOKEN is required")
    if args.host != "127.0.0.1":
        sys.exit("Refusing to bind non-loopback host")
    _start_parent_watchdog(args.parent_pid)
    server = HTTPServer((args.host, args.port), Handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        server.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        unload_model()
        server.server_close()


if __name__ == "__main__":
    main()
