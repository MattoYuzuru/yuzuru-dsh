// Optional, explicitly requested personal previews for the pinned local
// Silero setup. Run offline. No user speech, keys or requests are consumed.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SILERO_EXAMPLES } from '../core/voice-call/tts/examples.js';
import { TtsRuntimeManager } from '../core/voice-call/tts/tts-runtime-manager.js';

const root = join(homedir(), '.local/share/dsh-proactive-bots/silero-ru-v5.6');
const engineId = 'local-silero-v5';
const runtime = new TtsRuntimeManager({ localFilesOnly:true,
  fetchImpl(url, options) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/(?:load|unload|health|synthesize)$/u.test(String(url))) throw new Error('offline');
    return fetch(url, { ...options, redirect:'error' });
  } });
try {
  const config = await runtime.health(engineId);
  if (!config.ready || config.snapshotDir !== join(root, 'v5_6_ru.pt')) throw new Error('Install Silero RU 5.6 first');
  const folder = join(root, 'examples');
  await mkdir(folder, { recursive:true, mode:0o700 });
  const text = 'На дорогу уйдёт примерно сорок пять минут.';
  for (const { id, voice } of SILERO_EXAMPLES) {
    const data = [];
    for await (const part of runtime.synthesizeStream({ engineId, text, voice, language:'ru' })) {
      data.push(Buffer.from(part.audioBase64, 'base64'));
    }
    const audio = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1',
      '-i', 'pipe:0', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', 'pipe:1'],
      { input:Buffer.concat(data), timeout:10000, maxBuffer:50000 });
    if (audio.length < 10000 || audio.toString('ascii', 0, 3) !== 'ID3') throw new Error('Unexpected MP3');
    try {
      await writeFile(join(folder, id + '.mp3'), audio, { flag:'wx', mode:0o600 });
      console.log('Prepared ' + voice);
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
} finally { await runtime.dispose(); }
