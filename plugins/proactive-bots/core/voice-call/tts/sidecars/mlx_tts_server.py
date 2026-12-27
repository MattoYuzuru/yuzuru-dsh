#!/usr/bin/env python3
"""
Loopback-only HTTP/1.1 streaming PCM16 TTS sidecar for Apple Silicon.

Supports:
  - mlx-audio streaming TTS (Qwen3-TTS 1.7B/0.6B 8-bit MLX, Fun-CosyVoice3 0.5B 8-bit MLX)
  - Silero TTS v5 on CPU with a dedicated offline PyTorch environment

Security invariants:
  - Strictly binds 127.0.0.1 only
  - Constant-time Bearer token auth via DSH_TTS_TOKEN env var (never argv)
  - Optional HF_HUB_OFFLINE=1 / TRANSFORMERS_OFFLINE=1 enforcement
  - 1.5s parent-PID watchdog guaranteeing zero orphan processes
  - Explicit mx.clear_cache() + gc.collect() on /unload
  - Silent request logging so user speech text never leaks to stdout/stderr
"""

import argparse
import gc
import hashlib
import hmac
import inspect
import io
import json
import os
import signal
import struct
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("DSH_TTS_TOKEN", "").strip()
TARGET_SAMPLE_RATE = 24000

# MLX streams are thread-local. HTTP keep-alive and separate connections must
# share the same model thread for load, generation, streaming and unload.
MODEL_WORKER = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dots-tts")
STATE_LOCK = threading.Lock()
SYNTH_LOCK = threading.Lock()
STATE = {
    "model": None,
    "backend": None,
    "model_id": None,
    "hf_repo": None,
    "sample_rate": TARGET_SAMPLE_RATE,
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

    t = threading.Thread(target=_watch, name="dsh-tts-parent-watchdog", daemon=True)
    t.start()


def _to_pcm16_bytes(samples, src_sr: int = TARGET_SAMPLE_RATE, dst_sr: int = TARGET_SAMPLE_RATE) -> bytes:
    """Convert numpy/torch/mlx/list float32 [-1, 1] audio array to mono 16-bit signed LE PCM."""
    try:
        import numpy as np
    except ImportError:
        # Pure-Python fallback if numpy is absent
        arr = list(samples)
        if not arr:
            return b""
        clipped = [max(-1.0, min(1.0, float(x))) for x in arr]
        return struct.pack(f"<{len(clipped)}h", *(int(x * 32767.0) for x in clipped))

    if hasattr(samples, "detach"):
        arr = samples.detach().cpu().numpy()
    elif hasattr(samples, "tolist") and not isinstance(samples, np.ndarray):
        arr = np.asarray(samples, dtype=np.float32)
    else:
        arr = np.asarray(samples, dtype=np.float32)

    if arr.ndim > 1:
        arr = arr.reshape(-1)
    if arr.size == 0:
        return b""

    if src_sr and dst_sr and int(src_sr) != int(dst_sr) and arr.size > 1:
        new_len = max(1, int(round(arr.size * (float(dst_sr) / float(src_sr)))))
        x_old = np.linspace(0.0, 1.0, num=arr.size, endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=new_len, endpoint=False)
        arr = np.interp(x_new, x_old, arr).astype(np.float32)

    arr = np.clip(arr, -1.0, 1.0)
    pcm = (arr * 32767.0).astype("<i2")
    return pcm.tobytes()


def _wrap_wav(pcm_bytes: bytes, sample_rate: int = TARGET_SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


def unload_model():
    with SYNTH_LOCK:
        with STATE_LOCK:
            STATE["model"] = None
            STATE["backend"] = None
            STATE["model_id"] = None
            STATE["hf_repo"] = None
            STATE["snapshot"] = None
            STATE["sample_rate"] = TARGET_SAMPLE_RATE
        gc.collect()
        try:
            import mlx.core as mx
            mx.clear_cache()
        except Exception:
            pass
        try:
            import torch
            if hasattr(torch, "mps") and torch.backends.mps.is_available():
                torch.mps.empty_cache()
        except Exception:
            pass


VOICE_DESIGN_PRESETS = {
    "prime_warm_male": "Natural young adult male voice, warm baritone, clear Russian and English diction, relaxed conversational cadence, clean studio microphone sound.",
    "akira_crisp_female": "Natural young adult female voice, warm and clear diction in Russian and English, friendly conversational tone, studio quality.",
    "calm_analyst": "Calm, articulate adult male voice, clear pronunciation, steady conversational pace, studio clarity.",
    "friendly_companion": "Friendly, expressive conversational voice with natural Russian and English intonation, crisp and clear.",
    "default": "Natural, warm, clear conversational assistant voice in Russian and English, studio clarity.",
}

LANG_CODE_MAP = {
    "ru": "Russian",
    "ru-ru": "Russian",
    "en": "English",
    "en-us": "English",
    "auto": "auto",
}


def _supports_param(fn, name: str) -> bool:
    try:
        sig = inspect.signature(fn)
        if name in sig.parameters:
            return True
        return any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
    except Exception:
        return False


# This Torch package contains executable code. Bind the optional offline
# installation to the exact official v5.6 release, never to a mutable URL.
SILERO_RU_SHA256 = "04cc9b1d08ce38bcaa9d02c488d80d3e6806d17f7eaa7c95982f36a3cbf50b2e"


def _checked_silero(file):
    digest = hashlib.sha256()
    for block in iter(lambda: file.read(1024 * 1024), b""):
        digest.update(block)
    if not hmac.compare_digest(digest.hexdigest(), SILERO_RU_SHA256):
        raise RuntimeError("Unexpected Silero v5.6 package")
    file.seek(0)
    return file


def _silero_parts(text, limit=700):
    # The Russian model expects short phrases. Split *after* normalizing
    # numbers to words. Never clip a word or silently discard the remainder.
    while len(text) > limit:
        cut = max(text.rfind(sep, 0, limit) for sep in (". ", "! ", "? ", "; ", ", "))
        if cut < limit // 2:
            cut = text.rfind(" ", 0, limit + 1)
        if cut <= 0:
            raise ValueError("Silero input token too long")
        if text[cut] != " ":
            cut += 1
        yield text[:cut]
        text = text[cut:].lstrip()
    if text:
        yield text


# This is the sidecar's allocator, not a process-wide change to Harness.
# Unbounded cached Metal allocations can outlive decoded utterances by
# minutes. A cache limit keeps the weights warm and releases idle buffers.
MLX_CACHE_BYTES = 320 * 1024 * 1024


def _bound_mlx_cache(mx):
    setter = getattr(mx, "set_cache_limit", None) or getattr(getattr(mx, "metal", None), "set_cache_limit", None)
    if not callable(setter):
        raise RuntimeError("Local voice requires MLX with cache limit support")
    setter(MLX_CACHE_BYTES)


def load_model(req: dict):
    backend = (req.get("backend") or "mlx-audio").strip()
    model_id = (req.get("modelId") or backend).strip()
    hf_repo = (req.get("hfRepo") or "").strip()
    snapshot_dir = req.get("snapshotDir")
    local_files_only = bool(req.get("localFilesOnly", True))

    with STATE_LOCK:
        if (
            STATE["model"] is not None
            and STATE["backend"] == backend
            and STATE["model_id"] == model_id
            and STATE["hf_repo"] == hf_repo
            and STATE.get("snapshot") == snapshot_dir
        ):
            return {"ok": True, "model": model_id, "backend": backend, "cached": True, "sampleRate": STATE["sample_rate"]}

    unload_model()
    t0 = time.time()

    if local_files_only:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"

    if backend == "mlx-audio":
        target = snapshot_dir if (isinstance(snapshot_dir, str) and snapshot_dir and os.path.isdir(snapshot_dir)) else hf_repo
        if not target:
            raise ValueError("hfRepo or snapshotDir is required for mlx-audio backend")
        import mlx.core as mx
        _bound_mlx_cache(mx)
        from mlx_audio.tts.utils import load_model as mlx_load_model
        model = mlx_load_model(target)
        sr = int(getattr(model, "sample_rate", TARGET_SAMPLE_RATE) or TARGET_SAMPLE_RATE)
        # Warm up MLX graphs once so the very first call utterance achieves ~160ms streaming TTFA
        try:
            warm_kw = {"text": "Ок."}
            if _supports_param(model.generate, "instruct") and "voicedesign" in (hf_repo + model_id).lower():
                warm_kw["instruct"] = VOICE_DESIGN_PRESETS["prime_warm_male"]
            if _supports_param(model.generate, "lang_code"):
                warm_kw["lang_code"] = "Russian"
            if _supports_param(model.generate, "stream"):
                warm_kw["stream"] = True
            if _supports_param(model.generate, "streaming_interval"):
                warm_kw["streaming_interval"] = 0.5
            for _ in model.generate(**warm_kw):
                break
        except Exception:
            pass
    elif backend == "silero-v5":
        import torch
        torch.set_num_threads(min(3, os.cpu_count() or 3))
        local_pt = snapshot_dir if (isinstance(snapshot_dir, str) and snapshot_dir and os.path.isfile(snapshot_dir)) else None
        if local_pt:
            with open(local_pt, "rb") as package:
                if os.path.basename(local_pt) == "v5_6_ru.pt":
                    _checked_silero(package)
                importer = torch.package.PackageImporter(package)
                model = importer.load_pickle("tts_models", "model")
                model.to(torch.device("cpu"))
        elif local_files_only:
            raise RuntimeError("Silero v5 offline weights unavailable")
        else:
            model, _ = torch.hub.load(
                repo_or_dir="snakers4/silero-models",
                model="silero_tts",
                language="ru",
                speaker="v5_ru",
                trust_repo=True,
            )
            model.to(torch.device("cpu"))
        with torch.inference_mode():
            model.apply_tts(text="Готово.", speaker="xenia", sample_rate=TARGET_SAMPLE_RATE)
        sr = TARGET_SAMPLE_RATE
    else:
        raise ValueError(f"Unsupported TTS backend: {backend}")

    with STATE_LOCK:
        STATE["model"] = model
        STATE["backend"] = backend
        STATE["model_id"] = model_id
        STATE["hf_repo"] = hf_repo
        STATE["snapshot"] = snapshot_dir
        STATE["sample_rate"] = sr

    return {
        "ok": True,
        "model": model_id,
        "backend": backend,
        "offline": local_files_only,
        "sampleRate": sr,
        "loadSeconds": round(time.time() - t0, 3),
    }


def _without_qwen_lead(chunks):
    """Remove only quiet pre-roll before the first voiced Qwen sample.

    Preserve 80 ms (including across packets) for unvoiced consonants. Never
    gate pauses, trailing sounds or the first packet of an already active
    stream. If no clear onset appears within a second, pass quiet audio
    through intact. The bound also limits time-to-first-byte on soft clips.
    """
    chunks = iter(chunks)
    prefix = b""
    keep = TARGET_SAMPLE_RATE * 80 // 1000
    limit = TARGET_SAMPLE_RATE * 2
    for pcm in chunks:
        if not pcm:
            continue
        start = None
        # The decoder can have a near-constant DC offset during pre-roll.
        # Look for a 5 ms sample range of 110 units or any peak >= 240
        # (-42.7 dBFS), not a quiet constant level. Work on little-endian
        # PCM; this sidecar is also tested without NumPy.
        low, high = 32767, -32768
        for index, (level,) in enumerate(struct.iter_unpack("<h", pcm)):
            if level < low:
                low = level
            if level > high:
                high = level
            if high - low >= 110 or abs(level) >= 240:
                start = index - index % 120
                break
            if index % 120 == 119:
                low, high = 32767, -32768
        if start is not None:
            begin = max(0, len(prefix) + 2 * (start - keep))
            yield (prefix + pcm)[begin:]
            yield from chunks
            return
        prefix += pcm
        if len(prefix) >= limit:
            if any(prefix):
                yield prefix
                yield from chunks
                return
            # Retain only the safety margin of true digital silence.
            prefix = prefix[-keep * 2:]
    if any(prefix):
        yield prefix


def iter_synthesize_pcm16(req: dict):
    """Yield 24 kHz mono PCM16 byte chunks for low-latency HTTP streaming."""
    text = str(req.get("text") or "").strip()
    if not text:
        return
    voice = str(req.get("voice") or "").strip()
    language = str(req.get("language") or "ru").strip()
    speed = float(req.get("speed") or 1.0)
    instruct = str(req.get("style") or req.get("instruct") or "").strip()

    with SYNTH_LOCK:
        with STATE_LOCK:
            model = STATE["model"]
            backend = STATE["backend"]
            model_sr = STATE["sample_rate"]
            cur_repo = str(STATE.get("hf_repo") or "")
            cur_id = str(STATE.get("model_id") or "")

        if model is None:
            raise RuntimeError("No TTS model loaded; call /load first")
        # A second call may have loaded a different model between this
        # request's prepare and synthesize. Never speak with its voice.
        if req.get("modelId") and req["modelId"] != cur_id:
            raise RuntimeError("TTS model changed before synthesis")

        if backend == "mlx-audio":
            is_voice_design = "voicedesign" in (cur_repo + cur_id).lower()
            is_qwen3 = "qwen3" in (cur_repo + cur_id).lower()

            kwargs = {"text": text}
            if cur_id == "local-voxcpm2":
                # VoxCPM2 accepts **kwargs but ignores "voice". Select only bundled,
                # synthetic reference clips. Never use a caller-provided file path.
                preset = "studio_male" if voice == "studio_male" else "studio_female"
                kwargs["ref_audio"] = os.path.join(os.path.dirname(__file__), preset + ".wav")
                if instruct:
                    kwargs["instruct"] = instruct
            elif is_voice_design:
                preset = VOICE_DESIGN_PRESETS.get(voice, VOICE_DESIGN_PRESETS["prime_warm_male"])
                # Preserve persona/gender preset while optionally layering style instructions!
                resolved_instruct = f"{preset} Style: {instruct}" if (instruct and instruct not in preset) else preset
                if _supports_param(model.generate, "instruct"):
                    kwargs["instruct"] = resolved_instruct
            else:
                if voice and voice != "default" and _supports_param(model.generate, "voice"):
                    kwargs["voice"] = voice
                if instruct and _supports_param(model.generate, "instruct"):
                    kwargs["instruct"] = instruct

            if language and _supports_param(model.generate, "lang_code"):
                # Auto-detect Cyrillic text so Qwen3-TTS NEVER synthesizes Russian prose with lang_code="English"!
                has_cyrillic = any(("\u0400" <= ch <= "\u04ff") for ch in text)
                if is_qwen3 and has_cyrillic:
                    kwargs["lang_code"] = "Russian"
                elif is_qwen3 and language.lower() in ("auto", ""):
                    kwargs["lang_code"] = "English"
                else:
                    kwargs["lang_code"] = LANG_CODE_MAP.get(language.lower(), "Russian" if is_qwen3 else language)
            if speed != 1.0 and _supports_param(model.generate, "speed"):
                kwargs["speed"] = speed
            if _supports_param(model.generate, "stream"):
                kwargs["stream"] = True
            if is_qwen3 and _supports_param(model.generate, "streaming_interval"):
                kwargs["streaming_interval"] = 0.5

            def pcm_stream():
                for item in model.generate(**kwargs):
                    audio = getattr(item, "audio", item)
                    sr = int(getattr(item, "sample_rate", model_sr) or model_sr)
                    pcm = _to_pcm16_bytes(audio, src_sr=sr, dst_sr=TARGET_SAMPLE_RATE)
                    if pcm:
                        yield pcm

            stream = pcm_stream()
            yield from (_without_qwen_lead(stream) if is_qwen3 else stream)
        elif backend == "silero-v5":
            speaker = voice if voice in {"aidar", "baya", "kseniya", "xenia", "eugene"} else "xenia"
            import torch
            parts = list(_silero_parts(text))
            for part in parts:
                with torch.inference_mode():
                    audio = model.apply_tts(
                        text=part,
                        speaker=speaker,
                        sample_rate=TARGET_SAMPLE_RATE,
                        put_accent=True,
                        put_yo=True,
                    )
                pcm = _to_pcm16_bytes(audio, src_sr=TARGET_SAMPLE_RATE, dst_sr=TARGET_SAMPLE_RATE)
                # Emit in ~100ms streaming slices (4800 bytes @ 24 kHz mono PCM16)
                step = 4800
                for offset in range(0, len(pcm), step):
                    yield pcm[offset:offset + step]
        else:
            raise RuntimeError(f"Unsupported active backend: {backend}")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return  # Keep stdout/stderr clean; never leak speech content to logs.

    def _check_auth(self):
        if not TOKEN:
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return False
        auth = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        if not hmac.compare_digest(auth, expected):
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return False
        return True

    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 2 * 1024 * 1024:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        if not self._check_auth():
            return
        if self.path == "/health":
            with STATE_LOCK:
                self._send_json(200, {
                    "ok": True,
                    "model": STATE["model_id"],
                    "backend": STATE["backend"],
                    "sampleRate": TARGET_SAMPLE_RATE,
                })
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        if not self._check_auth():
            return
        try:
            req = self._read_json()
        except (ValueError, UnicodeError):
            self._send_json(400, {"ok": False, "error": "Invalid JSON"})
            return
        MODEL_WORKER.submit(self._post_on_model_thread, req).result()

    def _post_on_model_thread(self, req):
        headers_sent = False
        try:
            if self.path == "/load":
                self._send_json(200, load_model(req))
            elif self.path == "/unload":
                unload_model()
                self._send_json(200, {"ok": True})
            elif self.path == "/synthesize":
                out_format = str(req.get("format") or "pcm16").lower()
                if out_format == "wav":
                    pcm_all = b"".join(iter_synthesize_pcm16(req))
                    wav_bytes = _wrap_wav(pcm_all, TARGET_SAMPLE_RATE)
                    headers_sent = True
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/wav")
                    self.send_header("Content-Length", str(len(wav_bytes)))
                    self.send_header("X-Sample-Rate", str(TARGET_SAMPLE_RATE))
                    self.send_header("X-Channels", "1")
                    self.send_header("X-Format", "wav")
                    self.end_headers()
                    self.wfile.write(wav_bytes)
                    return

                # Pull first non-empty PCM chunk BEFORE committing HTTP 200 headers so pre-audio errors return real HTTP 500 JSON!
                gen = iter_synthesize_pcm16(req)
                try:
                    first_chunk = None
                    for candidate in gen:
                        if candidate:
                            first_chunk = candidate
                            break
                    if first_chunk is None:
                        self._send_json(500, {"ok": False, "error": "TTS model produced empty audio"})
                        return

                    headers_sent = True
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("X-Sample-Rate", str(TARGET_SAMPLE_RATE))
                    self.send_header("X-Channels", "1")
                    self.send_header("X-Format", "pcm16")
                    self.end_headers()
                    self.wfile.write(f"{len(first_chunk):x}\r\n".encode("ascii"))
                    self.wfile.write(first_chunk)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                    for pcm_chunk in gen:
                        if not pcm_chunk:
                            continue
                        self.wfile.write(f"{len(pcm_chunk):x}\r\n".encode("ascii"))
                        self.wfile.write(pcm_chunk)
                        self.wfile.write(b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                finally:
                    # Deterministically close generator on BrokenPipeError/error so SYNTH_LOCK is released immediately!
                    gen.close()
            else:
                self._send_json(404, {"ok": False, "error": "Not found"})
        except BrokenPipeError:
            pass
        except Exception as exc:
            if not headers_sent:
                self._send_json(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:240]})
            else:
                # Headers already committed; abort connection cleanly rather than writing JSON text into PCM stream!
                self.close_connection = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--parent-pid", type=int, default=int(os.environ.get("DSH_PARENT_PID", "0") or 0))
    args = parser.parse_args()

    if not TOKEN:
        sys.exit("DSH_TTS_TOKEN is required")
    if args.host != "127.0.0.1":
        sys.exit("Refusing to bind non-loopback host")

    _start_parent_watchdog(args.parent_pid)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        server.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        server.server_close()
        MODEL_WORKER.submit(unload_model).result()
        MODEL_WORKER.shutdown(wait=True)


if __name__ == "__main__":
    main()
