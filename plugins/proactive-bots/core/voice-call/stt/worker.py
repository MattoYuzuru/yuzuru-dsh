"""Private Dots worker. One verified GigaAM-v4 RNNT, one PCM frame at a time."""

import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import types


def verified_snapshot():
    pins = json.loads(Path(__file__).with_name("gigaam-v4.json").read_bytes())
    repo = Path.home() / ".cache/huggingface/hub/models--ai-sage--GigaAM-v4"
    snapshot = repo / "snapshots" / pins["revision"]
    if snapshot.resolve(strict=True) != snapshot:
        raise ValueError("Unexpected snapshot location")
    assets = {}
    for name, pin in pins["files"].items():
        blob = repo / "blobs" / pin.get("oid", pin["sha256"])
        path = (snapshot / name).resolve(strict=True)
        if path != blob:
            raise ValueError("Unexpected asset location")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size != pin["size"]:
                raise ValueError("Invalid asset")
            data = source.read(pin["size"])
        if hashlib.sha256(data).hexdigest() != pin["sha256"]:
            raise ValueError("Asset digest mismatch")
        assets[name] = data
    return assets


def load():
    if sys.version_info[:3] != (3, 13, 15) or not sys.flags.isolated or not sys.flags.no_site:
        raise RuntimeError("Unexpected Python environment")
    if os.getenv("HF_HUB_OFFLINE") != "1" or os.getenv("TRANSFORMERS_OFFLINE") != "1":
        raise RuntimeError("Offline mode required")
    # Keep verified bytes through execution and deserialization. Never import
    # a cached .pyc, search the hub for a revision or reopen a verified path.
    assets = verified_snapshot()
    # -I -S excludes ambient packages and executable .pth/sitecustomize hooks.
    # Only the existing, owner-managed venv supplies third-party dependencies.
    venv = Path.home() / ".dsh/speech-to-text/venvs/gigaam"
    sys.path.append(str(venv / "lib/python3.13/site-packages"))
    import torch
    from safetensors.torch import load as tensors

    if not torch.backends.mps.is_available():
        raise RuntimeError("MPS unavailable")
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    torch.mps.set_per_process_memory_fraction(min(0.7, 4 * 1024**3 / torch.mps.recommended_max_memory()))
    giga = types.ModuleType("dots_gigaam_v4")
    sys.modules[giga.__name__] = giga
    exec(compile(assets.pop("modeling_gigaam.py"), "modeling_gigaam.py", "exec"), giga.__dict__)

    # The pinned Transformers wrapper normally opens two tokenizer files
    # and calls ffmpeg on a filename. Bind those readers to memory only.
    tokenizers = {key: value for key, value in assets.items() if key.endswith(".model")}

    class Tokenizer(giga.SentencePieceProcessor):
        def load(self, name):
            return self.LoadFromSerializedProto(tokenizers[name])

    giga.SentencePieceProcessor = Tokenizer
    giga.load_audio = lambda wave: wave
    config = giga.GigaAMConfig(**json.loads(assets["config.json"]))
    config._tokenizer_paths = {name: name for name in tokenizers}
    # The strict state dict below replaces every parameter. Skip the ~1 GB
    # of throwaway random weights during cold start.
    from transformers.modeling_utils import no_init_weights

    with no_init_weights():
        model = giga.GigaAMModel(config)
    model.load_state_dict(tensors(assets.pop("model.safetensors")), strict=True, assign=True)
    # The two heads decode independently. Dots uses formatted text only.
    del model.model.heads["raw"]
    model.float().eval().to("mps")
    vad = giga._GigaAMVAD(json.loads(assets["vad_config.json"]))
    vad.load_state_dict(tensors(assets.pop("vad.safetensors")), strict=True)
    vad.eval().to("mps")

    @torch.inference_mode()
    def transcribe(pcm):
        wave = torch.frombuffer(pcm, dtype=torch.int16).float().div_(32768)
        if wave.numel() <= giga.LONGFORM_THRESHOLD:
            result = model.transcribe(wave)
        else:
            result = model.transcribe_longform(wave, vad=vad, fr_batch_size=2, vad_batch_size=2)
        return result["e2e"].text.strip()

    return transcribe


def main():
    transcribe = load()
    transcribe(bytearray(32000))  # Prime first-use MPS kernels before marking ready.
    print('{"ready":true}', flush=True)
    source = sys.stdin.buffer
    while header := source.read(4):
        size = int.from_bytes(header, "little")
        if len(header) != 4 or size % 2 or not 3200 <= size <= 120 * 32000:
            return 1
        pcm = bytearray(size)
        if source.readinto(pcm) != size:
            return 1
        print(json.dumps({"text": transcribe(pcm)}, ensure_ascii=False), flush=True)
        del pcm
    return 0


if __name__ == "__main__":
    sys.exit(main())
