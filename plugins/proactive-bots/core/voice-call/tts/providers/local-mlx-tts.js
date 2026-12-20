/**
 * Local Apple Silicon MLX / Silero TTS Provider Adapter (`local-mlx-tts.js`).
 *
 * Wraps `TtsRuntimeManager` behind the unified streaming TTS provider interface.
 */

import { getTtsEngineMeta } from '../tts-catalog.js';
import { TtsRuntimeManager } from '../tts-runtime-manager.js';

export class LocalMlxTtsProvider {
  constructor({ runtimeManager = null, ramGuard = null, ...runtimeOptions } = {}) {
    this.runtimeManager = runtimeManager ?? new TtsRuntimeManager({ ramGuard, ...runtimeOptions });
  }

  async isAvailable(engineId = 'local-qwen3-tts-1.7b') {
    const meta = getTtsEngineMeta(engineId);
    if (!meta || meta.location !== 'local') return false;
    const h = await this.runtimeManager.health(engineId);
    return Boolean(h.ready);
  }

  async prepare(engineId, signal, options = {}) {
    return this.runtimeManager.prepare(engineId, signal, options);
  }

  async *synthesizeStream(request) {
    yield* this.runtimeManager.synthesizeStream(request);
  }

  scheduleIdleUnload(ms = null) {
    this.runtimeManager.scheduleIdleUnload(ms);
  }

  status() {
    return this.runtimeManager.status();
  }

  async unload() {
    return this.runtimeManager.unload();
  }

  async dispose() {
    return this.runtimeManager.dispose();
  }
}
