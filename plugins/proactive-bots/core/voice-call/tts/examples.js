import { open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { join } from 'node:path';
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

// Optional locally generated previews. No model or Silero audio is
// redistributed. Fixed filenames only, no caller-supplied paths.
export const SILERO_EXAMPLES = Object.freeze(['xenia', 'eugene', 'baya', 'aidar', 'kseniya']
  .map(voice => Object.freeze({ id:'ru-' + voice, engineId:'local-silero-v5', voice })));

const sampleDirectory = () => join(homedir(), '.local/share/dsh-proactive-bots/silero-ru-v5.6/examples');

async function installedSample(entry, read = false) {
  let fd;
  try {
    fd = await open(join(sampleDirectory(), entry.id + '.mp3'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fd.stat();
    if (!st.isFile() || st.size < 10000 || st.size > 50000 || st.nlink !== 1 ||
        (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) return null;
    const bytes = Buffer.alloc(read ? st.size : 3);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || bytes.toString('ascii', 0, 3) !== 'ID3') return null;
    return read ? bytes : entry;
  } catch { return null; }
  finally { await fd?.close().catch(() => {}); }
}

export async function speechExamples() {
  const local = await Promise.all(SILERO_EXAMPLES.map(entry => installedSample(entry)));
  return [...local.filter(Boolean), ...SPEECH_EXAMPLES];
}

export async function speechExample(id) {
  const local = SILERO_EXAMPLES.find(item => item.id === id);
  const entry = local ?? SPEECH_EXAMPLES.find(item => item.id === id);
  if (!entry) throw new ValidationError('Unknown voice sample');
  let audio;
  try {
    audio = local ? await installedSample(entry, true)
      : await readFile(new URL('./examples/' + entry.id + '.mp3', import.meta.url));
    if (!audio) throw new Error('not installed');
  } catch {
    throw new ValidationError('This voice sample is not installed');
  }
  return { ...entry, audioBase64: audio.toString('base64'), format: 'mp3' };
}
