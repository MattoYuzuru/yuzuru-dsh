# Local Voice Dictation (`@local/dsh-voice-whisper` v0.7.1)

English | [Русский](README.ru.md)

Local multi-engine dictation for DeepSeek Harness (**Whisper**, **Parakeet Ultra / v3 MLX**, **Fluid Speech Pro**, **GigaAM MPS**) with warm offline runtimes, adaptive VAD, a hallucination filter, a self-learning dictionary, and optional local LLM cleanup (**Super-Edit**). With local recognition, audio stays on the device. If you select an external recognition provider, it receives the audio.

## Features

- **Warm local offline runtimes (exactly 1 active process in RAM):**
  - **Whisper (`whisper-server`)**: `large-v3-turbo`, `large-v3-turbo-q5_0`, `large-v3` with `--flash-attn`, `--suppress-nst`, anti-hallucination thresholds (`--no-speech-thold`, `--entropy-thold`, `--logprob-thold`), `verbose_json` segment filtering, `carry_initial_prompt`, and without the `-nt` bug. Automatic fallback to `whisper-cli`.
  - **Parakeet / Fluid Speech (Apple MLX sidecar)**: `moondream/parakeet-ultra` (54.4× in `greedy` + experimental `beam+boost`), `mlx-community/parakeet-tdt-0.6b-v3` (`greedy` / `beam+boost`), `FluidVoice-Labs/fluid-speech-pro-mlx` (`clean_mode`).
  - **GigaAM (Apple MPS sidecar)**: `GigaAM-Multilingual-v2` (MPS + `language="auto"`) and `GigaAM-v4` (MPS), loaded strictly offline (`HF_HUB_OFFLINE=1`, `local_files_only=True`) from pinned local snapshots (~0.6–1.2 s cold start instead of network requests), with fail-closed Bearer authorization and a parent-PID watchdog.
  - Idle auto-unload from RAM + manual "Warm up" / "Unload" buttons + separate `loadSeconds` and `inferSeconds` telemetry.
- **Adaptive VAD + hallucination filter:** fast calibration of the room noise threshold (resistant to microphone warm-up silence and constant fan noise), trimming empty silence before WAV encoding, and post-STT filtering of subtitle artifacts (`DimaTorzok`, "Редактор субтитров" / "Subtitle editor", "Продолжение следует" / "To be continued", repetition loops) before logging and LLM processing.
- **Smart cleanup (Super-Edit):** optional streaming post-processing via **Ollama** (`think: false`, `keep_alive`) or **`llama-server`** (`--reasoning-budget 0`) with strict segment-order preservation, per-segment telemetry, a non-blocking fallback notification, `Off` / `Light` / `Clean` / `Structured` modes, a hotkey / `Escape` for quick insertion without cleanup, and protection against an "answer instead of an edit".
- **Self-learning dictionary and context:** compact storage of the correction journal and `sourceRefs`, support for terms with dots (`Gemini 4.Neon`, `6.2.Sol`, `chat.jpg`) without weakening path/code protection, smart hint ranking without alphabetical starvation, and chat auditing directly through `ctx.llm` without leaking empty sessions.

## Dictating into fields

In **Daily Plan** and **Automated Tasks**, place the cursor in the title, notes, or task instructions. You can select a fragment to replace. Press **⌥**, dictate the text, and press **OK** on the recording panel or press **⌥** again. **Esc** or **×** cancels dictation. If you chose a different shortcut, use it instead of ⌥.

Plain single-line text fields and multi-line notes inside Harness are supported. Passwords, read-only fields, and rich-text editors are excluded. If the field was closed, its contents changed, or the text exceeds the length limit, copy the transcript from the panel. Field dictation uses the shared dictionary without chat history. The plugin does not add it to the dictation journal and does not submit the form.

Chat keeps its familiar microphone. At startup, the plugin retries the status request up to five times while Harness connects the session. On a persistent error, manual refresh remains available.

[Details and Apple Silicon benchmarks](docs/DETAIL.md)

## Dictating in chat

- Click the microphone icon in the chat **or press the selected hotkey (Option `⌥` by default)** — recording starts.
- Switch between chats and windows — recording continues; an indicator is shown next to the original chat in the sidebar.
- Press **Option (`⌥`) again** or the ■ button — recording stops, is transcribed (and, with Super-Edit enabled, cleaned of filler words), and is inserted into the draft of the **original** chat.
- While cleanup is running (`Polishing text…`), pressing the hotkey again or `Escape` immediately inserts the raw text corrected by the dictionary.

## Extending to new models

See the step-by-step specification for developers and AI agents in [ADAPTER_GUIDE.md](ADAPTER_GUIDE.md).

## Developer commands

```sh
npm run build
npm run check
npm test
node dev/e2e.mjs
node tools/benchmark.mjs "/path/to/voice.ogg" --llm qwen3.5:2b --mode clean
node dev/runtime.mjs publish
node dev/runtime.mjs route-smoke
```

## Testing with DSH 0.3.0-rc.1

Enable the built-in Voice Input bundle before connecting Voice Whisper. The plugin reports recognizer readiness changes to DSH through the standard SpeechPreparation subscription. To verify, run `npm run check`, `npm test`, and `node tests/native-smoke.mjs /path/to/build.tgz`. The last command starts an isolated Web profile, checks the authorized status request, and does not enable the microphone. The path to another CLI can be passed via `DSH_TEST_CLI`.
