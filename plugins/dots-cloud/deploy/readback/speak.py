"""One offline utterance. stdin = UTF-8 prose, stdout = mono 22,050 Hz s16le."""
import hashlib
import json
from pathlib import Path
import re
import sys
import textwrap

import onnxruntime as ort
from piper_tts import PiperVoice
from piper_tts.config import PiperConfig, SynthesisConfig


def load_voice(path):
    manifest = Path(__file__).with_name("voices.sha256")
    pins = dict(line.split()[::-1] for line in manifest.read_text("ascii").splitlines())

    def checked(file, limit):
        with file.open("rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit or hashlib.sha256(data).hexdigest() != pins[file.name]:
            raise ValueError()
        return data

    # Load exactly the verified bytes, even if a bind mount is replaced mid-call.
    config = json.loads(checked(path.with_suffix(".onnx.json"), 8192))
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    session = ort.InferenceSession(checked(path, 64_000_000), sess_options=options,
                                   providers=["CPUExecutionProvider"])
    return PiperVoice(session=session, config=PiperConfig.from_dict(config))


def main():
    text = sys.stdin.buffer.read(4801).decode("utf-8").strip()
    if not 0 < len(text) <= 1200 or any(c in text for c in "<>[]"):
        raise ValueError()
    ort.disable_telemetry_events()
    ort.set_seed(42)
    voice = load_voice(Path(sys.argv[1]))
    synth = SynthesisConfig(volume=0.9, length_scale=1.08)
    # Bound single-sentence tensors even for a run-on answer or a long token.
    total = 4410
    sys.stdout.buffer.write(bytes(total))
    sentences = re.split(r"(?<=[.!?…])\s+", text)
    parts = (part for sentence in sentences
             for part in textwrap.wrap(sentence, width=170, break_on_hyphens=False))
    for part in parts:
        # A soft stop preserves the final consonant on Russian phrases.
        if part.endswith(("!", ".")):
            part = part.rstrip("!.") + "..."
        for chunk in voice.synthesize(part, synth):
            data = chunk.audio_int16_bytes
            total += len(data) + 7498
            if total > 180 * 44100:
                raise ValueError()
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.write(bytes(7498))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
