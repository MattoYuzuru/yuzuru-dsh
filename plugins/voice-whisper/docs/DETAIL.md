# Local Voice Dictation

On-device multi-engine dictation for DeepSeek Harness with warm runtimes, a self-learning terminology dictionary, and optional local LLM cleanup (**Super-Edit**). Local recognition keeps audio on this device. Selecting an external speech provider sends audio to that provider.

## Quick Start

- Choose your dictation shortcut in the top bar: **`Option (⌥)`** (default), **`Right Option (⌥→)`**, **`Double Option (⌥⌥)`**, **`Right Command (⌘→)`**, **`Option + Space (⌥Space)`**, **`Ctrl + Shift + Space (⌃⇧Space)`**, or **Off** (or click the microphone icon in the chat composer).
- Switch chats, open Plugins, or Alt+Tab freely — recording continues and delivers into the original chat draft.
- Press your shortcut again (or ■) to stop, transcribe, optionally run Super-Edit cleanup, and insert at your cursor.

## Dictating into fields

In **Daily Plan** or **Automated Tasks**, place the cursor in the title, notes or task instructions, or select text to replace. Tap **Option**, dictate, then click **OK** or tap **Option** again. **Esc** or **×** cancels. If you configured another shortcut, use that instead.

Standard text inputs and text areas inside Harness are supported. Passwords, read-only fields and rich editors are excluded. If the field disappears, its contents change or the text exceeds the length limit, copy the transcript from the panel. Field dictation uses the global dictionary without chat history. It never writes to the dictation journal or submits a form.

Chat keeps its existing microphone. The plugin retries status up to five times while Harness connects the session. A persistent error still offers manual refresh.

## Speech Engines (One Warm Runtime at a Time)

| Model | Speed (M5 Pro) | RAM | Mode |
|---|---:|---:|---|
| **Whisper large-v3-turbo** | 36.6× | 2018 MB | carry on |
| **Whisper large-v3-turbo q5_0** | 41.7× | 956 MB | carry on |
| **Whisper large-v3** | 12.2× | 3946 MB | carry on |
| **Parakeet Ultra** | 54.4× | 1362 MB | greedy |
| **Parakeet v3** | 24.7× | 592 MB | greedy |
| **Fluid Speech Pro** | 47.9× | 2591 MB | verbatim |
| **GigaAM Multilingual v2** | 36.3× | 1592 MB | auto |
| **GigaAM v4** | 98.6× | 1497 MB | MPS |

Source — local report `benchmarks/voice-stt-benchmark.json`. The benchmark covered 17 configurations and 19 recordings totalling 107.8 minutes on Apple M5 Pro. Speed is audio duration divided by inference time, excluding model loading and Super-Edit. No reference transcript was available to measure accuracy.

Switching models automatically unloads the previous process before starting the next one. Idle runtimes auto-unload to keep RAM clean.

## Smart Cleanup (Super-Edit)

Super-Edit processes completed segments during recording and finishes the remainder after Stop. Skip preserves completed edits and inserts remaining segments as recognized.

- **Off** — ASR + deterministic dictionary only (0 ms overhead).
- **Light** — punctuation, capitalization, and dictionary/context terms without rephrasing.
- **Clean fillers** — removes verbal fillers (*вот, короче, типа, ну, как бы*), stutters, and false starts while keeping all facts.
- **Structured** — `Clean fillers` plus clean paragraph breaks, bullet lists, and code backticks.

**Recommended local model (24 GB Mac):** `qwen3.5:4b` (best balance of speed and clean filler removal) or `qwen3.5:2b` (lighter) via **Ollama** (`think: false`, automatic `keep_alive` RAM unload).

## Self-Learning Dictionary, Presets & Audit

- **Improve recognition (Audit)** scans selected or recent chats with your chosen LLM and configurable **Reasoning effort**, finds recurring misrecognitions by context, and updates the shared dictionary + recognition context. **Estimate** runs a local zero-token dry-run before calling any LLM. Every audit can be rolled back in one click.
- **Shared-first Dictionary** applies across all projects by default, supports inline adding/editing, **Dictionary Presets** (9 themed packs across IT/AI, business, finance, design/media, and everyday apps with batch install & safe batch removal that preserves user-edited terms), smart relevance ranking for large vocabularies (up to 2,500 terms without slowing down Whisper or Smart Cleanup), and optional per-project filtering.
- **Activity & stats** displays local clickable charts of daily dictation volume, models used, recent STT vs Cleanup latency, and top dictionary auto-fixes.

## Privacy & Extensibility

- Audio is processed strictly locally on loopback (`127.0.0.1`) with per-process tokens and immediately deleted after transcription.
- Audit runs only when you click **Run audit** and redacts detected secrets before sending excerpts.
- Want to add a new STT engine or model? See `ADAPTER_GUIDE.md` in the plugin folder.
