import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Pass synthetic PCM through Dots' own capture encoder, with no microphone.
const source = await readFile(new URL('../client/src/08-voice-call-audio.js', import.meta.url), 'utf8');
const encode = runInNewContext(source + '\nencodeWave16k', { Float32Array });
export function wav(pcm) {
  const floats = Float32Array.from(pcm, n => n / (n < 0 ? 32768 : 32767));
  return Buffer.from(encode(floats));
}
