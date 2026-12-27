import { readFile } from 'node:fs/promises';
import { ValidationError } from '../../shared/errors.js';

// Bundled synthetic readings of the same sentence. No request text, keys,
// saved recordings, user paths or external media on this path.
export const SPEECH_EXAMPLES = Object.freeze([
  { id: 'ryan', engineId: 'local-qwen3-tts-0.6b', voice: 'Ryan' },
  { id: 'serena', engineId: 'local-qwen3-tts-0.6b', voice: 'Serena' },
  { id: 'male', engineId: 'local-voxcpm2', voice: 'studio_male' },
  { id: 'female', engineId: 'local-voxcpm2', voice: 'studio_female' },
  { id: 'kore-lite', engineId: 'gemini-3.8-flash-lite-tts', voice: 'Kore' },
  { id: 'kore', engineId: 'gemini-3.8-flash-tts', voice: 'Kore' },
  { id: 'marin', engineId: 'openai-gpt-realtime-2.1-mini', voice: 'marin' },
  { id: 'ryan-17', engineId: 'local-qwen3-tts-1.7b', voice: 'Ryan' },
  { id: 'serena-17', engineId: 'local-qwen3-tts-1.7b', voice: 'Serena' },
  { id: 'warm', engineId: 'local-qwen3-tts-voicedesign', voice: 'prime_warm_male' },
].map(Object.freeze));

export async function speechExample(id) {
  const entry = SPEECH_EXAMPLES.find(item => item.id === id);
  if (!entry) throw new ValidationError('Unknown voice sample');
  let audio;
  try {
    audio = await readFile(new URL('./examples/' + entry.id + '.mp3', import.meta.url));
  } catch {
    throw new ValidationError('This voice sample is not installed');
  }
  return { ...entry, audioBase64: audio.toString('base64'), format: 'mp3' };
}
