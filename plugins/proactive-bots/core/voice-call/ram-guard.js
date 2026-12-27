/**
 * Active Unified Memory RAM Guard (`ram-guard.js`).
 *
 * Prevents swap thrashing during live Voice Calls when combining warm STT + Local MLX TTS
 * + Local Ollama LLMs on memory-constrained machines. Probes Ollama `/api/ps`
 * non-blockingly (600ms timeout, degrades gracefully if Ollama is stopped) and
 * auto-recommends `local-silero-v5` (CPU) or browser/cloud TTS whenever projected
 * combined AI RAM exceeds the safe budget (configurable; by default ~42% of detected total RAM).
 */

import os from 'node:os';
import { LOCAL_TTS_RAM_MB } from './tts/local-memory.js';

function computeDefaultBudgetMb(totalBytes) {
  const totalMb = Number(totalBytes) / (1024 * 1024);
  if (!Number.isFinite(totalMb) || totalMb <= 0) return 4096;
  return Math.round(Math.max(1024, Math.min(32_768, totalMb * 0.42)));
}

export const DEFAULT_SAFE_AI_BUDGET_MB = computeDefaultBudgetMb(os.totalmem());

export { LOCAL_TTS_RAM_MB } from './tts/local-memory.js';

export const STT_RAM_MB = Object.freeze({
  'gigaam-dev': 1773,
  'gigaam-v4': 1497,
  'gigaam-v2': 1592,
  'parakeet-ultra': 1362,
  'parakeet-v3': 592,
  'whisper-turbo-q5': 956,
  'whisper-turbo': 2018,
  'fluid-speech-pro': 2645,
  'whisper-large-v3': 3946,
});

export class RamGuard {
  /**
   * @param {{
   *   safeAiBudgetMb?: number,
   *   ollamaBaseUrl?: string,
   *   ollamaTimeoutMs?: number,
   *   fetchImpl?: Function,
   *   osImpl?: { totalmem: () => number, freemem: () => number }
   * }} [options]
   */
  constructor({
    safeAiBudgetMb = null,
    ollamaBaseUrl = 'http://127.0.0.1:11434',
    ollamaTimeoutMs = 600,
    fetchImpl = null,
    osImpl = null,
  } = {}) {
    this.ollamaBaseUrl = ollamaBaseUrl;
    this.ollamaTimeoutMs = Math.max(100, Number(ollamaTimeoutMs) || 600);
    this.fetchImpl = fetchImpl;
    this.osImpl = osImpl ?? { totalmem: () => os.totalmem(), freemem: () => os.freemem() };
    this.safeAiBudgetMb = Number.isFinite(safeAiBudgetMb) && safeAiBudgetMb > 0
      ? Math.round(safeAiBudgetMb)
      : computeDefaultBudgetMb(this.osImpl.totalmem());
  }

  estimateTtsRamMb(engineId) {
    const key = String(engineId ?? '').trim().toLowerCase();
    if (!key) return 0;
    if (Object.prototype.hasOwnProperty.call(LOCAL_TTS_RAM_MB, key)) {
      return LOCAL_TTS_RAM_MB[key];
    }
    if (key.includes('cosyvoice')) return LOCAL_TTS_RAM_MB['local-cosyvoice3-0.5b'];
    if (key.includes('qwen3-tts-1.7b')) return LOCAL_TTS_RAM_MB['local-qwen3-tts-1.7b'];
    if (key.includes('qwen3-tts-0.6b')) return LOCAL_TTS_RAM_MB['local-qwen3-tts-0.6b'];
    if (key.includes('silero')) return LOCAL_TTS_RAM_MB['local-silero-v5'];
    // Cloud TTS engines consume 0 MB local GPU/unified RAM
    return 0;
  }

  estimateSttRamMb(sttModelId, measuredRamMb = null) {
    if (Number.isFinite(measuredRamMb) && measuredRamMb >= 0) {
      return Math.round(measuredRamMb);
    }
    const key = String(sttModelId ?? '').trim().toLowerCase();
    if (!key) return 0;
    if (Object.prototype.hasOwnProperty.call(STT_RAM_MB, key)) {
      return STT_RAM_MB[key];
    }
    return 1500;
  }

  /**
   * Non-blocking probe of Ollama `/api/ps` (short 600ms timeout).
   * Gracefully returns `{ reachable: false, models: [], totalMb: 0 }` if Ollama isn't running.
   */
  async probeOllamaPs() {
    // Listing the voice catalog checks each local engine concurrently.
    // Share that in-flight read only. A later call must see current load.
    if (!this.pendingProbe) {
      this.pendingProbe = this._readOllamaPs().finally(() => { this.pendingProbe = null; });
    }
    return this.pendingProbe;
  }

  async _readOllamaPs() {
    const fetcher = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetcher !== 'function') {
      return { reachable: false, models: [], totalMb: 0 };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.ollamaTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetcher(`${this.ollamaBaseUrl}/api/ps`, { signal: ac.signal, redirect:'error' });
      if (!res?.ok) return { reachable: false, models: [], totalMb: 0 };
      const data = await res.json();
      const models = [];
      let totalBytes = 0;
      for (const m of data?.models ?? []) {
        // A CPU model can have size_vram=0. On unified memory take the
        // larger reported allocation, never the sum of overlapping figures.
        const safeBytes = Math.max(0, ...[m?.size, m?.size_vram].map(Number).filter(Number.isFinite));
        totalBytes += safeBytes;
        models.push({
          name: String(m?.name ?? m?.model ?? 'unknown'),
          ramMb: Math.round(safeBytes / (1024 * 1024)),
        });
      }
      return {
        reachable: true,
        models,
        totalMb: Math.round(totalBytes / (1024 * 1024)),
      };
    } catch {
      return { reachable: false, models: [], totalMb: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Evaluate whether loading/keeping `ttsEngineId` fits inside the safe AI memory budget.
   */
  async check({
    ttsEngineId,
    sttModelId = 'gigaam-dev',
    activeSttRamMb = null,
    extraAiRamMb = 0,
    ollamaOverrideMb = null,
  } = {}) {
    const totalBytes = Number(this.osImpl.totalmem()) || 0;
    const freeBytes = Number(this.osImpl.freemem()) || 0;
    const totalRamGb = Number((totalBytes / 1e9).toFixed(1));
    const freeMb = Math.round(freeBytes / (1024 * 1024));

    // Derive the effective budget neutrally from detected RAM unless explicitly configured.
    const detectedBudgetMb = computeDefaultBudgetMb(totalBytes);
    const effectiveBudgetMb = Math.min(this.safeAiBudgetMb, detectedBudgetMb);

    const ollama = Number.isFinite(ollamaOverrideMb)
      ? { reachable: true, models: [], totalMb: Math.max(0, Math.round(ollamaOverrideMb)) }
      : await this.probeOllamaPs();

    const sttMb = this.estimateSttRamMb(sttModelId, activeSttRamMb);
    const ttsMb = this.estimateTtsRamMb(ttsEngineId);
    const extraMb = Number.isFinite(extraAiRamMb) && extraAiRamMb > 0 ? Math.round(extraAiRamMb) : 0;
    const projectedMb = ollama.totalMb + sttMb + ttsMb + extraMb;

    // Cloud / browser TTS (0 MB local) is always allowed regardless of local ML RAM load
    const allowed = ttsMb === 0 || projectedMb <= effectiveBudgetMb;

    let fallbackEngineId = null;
    let recommendation = ttsMb === 0
      ? 'Cloud/browser TTS adds 0 MB local unified memory.'
      : `Within safe AI memory budget (${projectedMb} MB / ${effectiveBudgetMb} MB).`;

    if (!allowed) {
      const sileroProjected = ollama.totalMb + sttMb + LOCAL_TTS_RAM_MB['local-silero-v5'] + extraMb;
      if (sileroProjected <= effectiveBudgetMb && ttsEngineId !== 'local-silero-v5' && ttsEngineId !== 'silero-v5') {
        fallbackEngineId = 'local-silero-v5';
        recommendation = `Projected AI RAM (${projectedMb} MB) exceeds ${effectiveBudgetMb} MB safe budget on ${totalRamGb} GB machine. Recommend local-silero-v5 (CPU) or browser/cloud TTS.`;
      } else {
        fallbackEngineId = 'browser-webspeech';
        recommendation = `Projected AI RAM (${projectedMb} MB) exceeds ${effectiveBudgetMb} MB safe budget on ${totalRamGb} GB machine. Recommend browser/cloud TTS or downgrading STT to parakeet-v3 (592 MB).`;
      }
    }

    const sttDowngradeSuggestion = !allowed && sttMb > 700 ? 'parakeet-v3' : null;

    return {
      allowed,
      projectedMb,
      budgetMb: effectiveBudgetMb,
      freeMb,
      totalRamGb,
      breakdown: {
        ollamaMb: ollama.totalMb,
        sttMb,
        ttsMb,
        extraAiRamMb: extraMb,
      },
      ollamaReachable: ollama.reachable,
      ollamaModels: ollama.models,
      recommendation,
      fallbackEngineId,
      sttDowngradeSuggestion,
    };
  }
}
