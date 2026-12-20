#!/usr/bin/env python3
"""
Loopback-only HTTP sidecar for GigaAM (GigaAM-v4 / GigaAM-Multilingual-v2).
Uses Apple Silicon MPS when available and defaults Multilingual-v2 to language='auto'
so mixed Russian + English technical terms keep Latin spelling instead of Cyrillic transliteration.
"""

import argparse
import base64
import gc
import hmac
import json
import os
import signal
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ.get("DSH_STT_TOKEN", "").strip()

STATE = {
    "model": None,
    "hf_repo": None,
    "snapshot_dir": None,
    "model_id": None,
    "multilingual": False,
    "device": "cpu",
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


def unload_model():
    STATE["model"] = None
    STATE["hf_repo"] = None
    STATE["snapshot_dir"] = None
    STATE["model_id"] = None
    STATE["multilingual"] = False
    gc.collect()
    try:
        import torch
        if torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass


def load_model(req: dict):
    hf_repo = req.get("hfRepo")
    revision = req.get("revision") or "rnnt"
    snapshot_dir = req.get("snapshotDir")
    local_files_only = bool(req.get("localFilesOnly", True))
    model_id = req.get("modelId") or hf_repo
    multilingual = bool(req.get("multilingual", False))
    if not hf_repo and not snapshot_dir:
        raise ValueError("hfRepo or snapshotDir is required")

    use_local_snap = (
        isinstance(snapshot_dir, str)
        and bool(snapshot_dir)
        and os.path.isdir(snapshot_dir)
        and os.path.isfile(os.path.join(snapshot_dir, "config.json"))
    )
    target_source = snapshot_dir if use_local_snap else hf_repo
    if STATE["model"] is not None and STATE["hf_repo"] == hf_repo and STATE["snapshot_dir"] == (snapshot_dir if use_local_snap else None):
        return {"ok": True, "model": model_id, "device": STATE["device"], "cached": True}

    unload_model()
    t0 = time.time()
    if local_files_only:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
    import torch
    from transformers import AutoModel

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    kwargs = {"trust_remote_code": True, "local_files_only": local_files_only}
    if not use_local_snap:
        kwargs["revision"] = revision
    if multilingual:
        kwargs["language"] = "auto"
    model = AutoModel.from_pretrained(target_source, **kwargs).eval()
    if device == "mps":
        try:
            model = model.to("mps")
        except Exception:
            device = "cpu"

    STATE["model"] = model
    STATE["hf_repo"] = hf_repo
    STATE["snapshot_dir"] = snapshot_dir if use_local_snap else None
    STATE["model_id"] = model_id
    STATE["multilingual"] = multilingual
    STATE["device"] = device
    return {"ok": True, "model": model_id, "device": device, "offline": local_files_only, "loadSeconds": round(time.time() - t0, 3)}


def transcribe_audio(req: dict):
    model = STATE["model"]
    if model is None:
        raise RuntimeError("No model loaded; call /load first")
    audio_b64 = req.get("audioBase64")
    if not audio_b64:
        raise ValueError("audioBase64 is required")
    wav_bytes = base64.b64decode(audio_b64)
    audio_seconds = float(req.get("audioSeconds") or 0)
    gigaam_lang_mode = req.get("gigaamLanguage") or "auto"
    req_lang = req.get("language") or "auto"

    t0 = time.time()
    tmp_dir = tempfile.mkdtemp(prefix="dsh-gigaam-")
    os.chmod(tmp_dir, 0o700)
    wav_path = os.path.join(tmp_dir, "input.wav")
    try:
        with open(wav_path, "wb") as f:
            f.write(wav_bytes)
        os.chmod(wav_path, 0o600)

        call_kwargs = {}
        if STATE["multilingual"]:
            call_kwargs["language"] = req_lang if gigaam_lang_mode == "follow" else "auto"

        if audio_seconds > 28.0:
            res = model.transcribe_longform(wav_path, **call_kwargs)
            e2e = res["e2e"]
            text = " ".join(seg.text.strip() for seg in e2e.segments if seg.text.strip()).strip()
        else:
            res = model.transcribe(wav_path, **call_kwargs)
            text = res["e2e"].text.strip()
    finally:
        try:
            os.remove(wav_path)
        except OSError:
            pass
        try:
            os.rmdir(tmp_dir)
        except OSError:
            pass

    return {
        "ok": True,
        "text": text,
        "inferenceSeconds": round(time.time() - t0, 3),
        "meta": {"device": STATE["device"], "language": call_kwargs.get("language", "default")},
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _check_auth(self):
        if not TOKEN:
            self._send(401, {"ok": False, "error": "Unauthorized"})
            return False
        auth = self.headers.get("Authorization", "")
        if not hmac.compare_digest(auth, f"Bearer {TOKEN}"):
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
            self._send(200, {"ok": True, "model": STATE["model_id"], "device": STATE["device"]})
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
