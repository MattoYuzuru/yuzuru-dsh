// Per-process voice budgets in MiB, including runtime and decoder working
// space. On Apple Silicon process RSS alone omits much of the Metal heap.
// See docs/voice-comparison.ru.md for the synthetic probe and limits.
export const LOCAL_TTS_RAM_MB = Object.freeze({
  'local-qwen3-tts-voicedesign': 4608,
  'local-voxcpm2': 6400,
  'local-qwen3-tts-1.7b': 4608,
  'qwen3-tts-1.7b-8bit': 4608,
  'local-qwen3-tts-0.6b': 3328,
  'qwen3-tts-0.6b-8bit': 3328,
  'local-cosyvoice3-0.5b': 4200,
  'cosyvoice3-0.5b-8bit': 4200,
  'local-silero-v5': 1024,
  'silero-v5': 1024,
  'browser-webspeech': 0,
});
