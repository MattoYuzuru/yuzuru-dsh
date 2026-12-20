import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CoreError, checkAbort, fail } from '../core/errors.js';
import { TranscribeQueue } from '../core/transcribe-queue.js';
import { defaultModelCatalog, discoverCatalog, inspectModelEntry } from '../core/model-catalog.js';
import { WhisperServerAdapter } from '../core/adapters/whisper-server-adapter.js';
import { HttpSidecarAdapter } from '../core/adapters/http-sidecar-adapter.js';

const execFile = promisify(nodeExecFile);

async function readRssMb(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const { stdout } = await execFile('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 1000 });
    const kb = Number(String(stdout).trim());
    return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
  } catch { return null; }
}

export function createDefaultAdapters({ timeoutMs = 120000 } = {}) {
  const mlxScript = fileURLToPath(new URL('../sidecars/mlx_stt_server.py', import.meta.url));
  const gigaamScript = fileURLToPath(new URL('../sidecars/gigaam_stt_server.py', import.meta.url));
  return new Map([
    ['whisper-server', new WhisperServerAdapter({ timeoutMs })],
    ['mlx-sidecar', new HttpSidecarAdapter({
      id: 'mlx-sidecar',
      displayName: 'Parakeet MLX Sidecar',
      scriptPath: mlxScript,
      capabilities: { prompt: false, boost: true, warmServer: true, cleanMode: true, punctuation: true },
      timeoutMs
    })],
    ['gigaam-sidecar', new HttpSidecarAdapter({
      id: 'gigaam-sidecar',
      displayName: 'GigaAM MPS Sidecar',
      scriptPath: gigaamScript,
      capabilities: { prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true },
      timeoutMs
    })]
  ]);
}

/**
 * Owns at most ONE warm STT runtime at a time.
 * Switching models unloads the previous adapter before preparing the new one.
 * Idle timeout automatically frees RAM; dispose() guarantees zero zombie processes.
 */
export class RuntimeManager {
  constructor({
    config = {},
    catalog,
    adapters,
    maxAudioSeconds = 120,
    maxQueue = 2,
    maxHints = 64,
    idleUnloadMs = 10 * 60 * 1000,
    fallbackModelId = 'whisper-turbo',
    now = Date.now,
    readMemoryMb = readRssMb,
    discover = discoverCatalog
  } = {}) {
    this.config = config;
    this.baseCatalog = catalog ?? defaultModelCatalog({ config });
    this.adapters = adapters ?? createDefaultAdapters({ timeoutMs: config.timeoutMs ?? 120000 });
    this.queue = new TranscribeQueue({ maxQueue, maxAudioSeconds, maxHints });
    this.idleUnloadMs = idleUnloadMs;
    this.fallbackModelId = fallbackModelId;
    this.now = now;
    this.readMemoryMb = readMemoryMb;
    this.discover = discover;

    this.activeAdapterId = null;
    this.activeModelId = null;
    this.lastUsedAt = 0;
    this.idleTimer = null;
    this.switchLock = Promise.resolve();
    this.healthCache = new Map();
    this.disposed = false;
  }

  get active() { return this.queue.active; }

  _invalidateHealthCache() {
    this.healthCache.clear();
  }

  setIdleUnloadMs(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 3600000) fail('INVALID_CONFIG', 'Invalid idleUnloadMs');
    this.idleUnloadMs = ms;
    this._scheduleIdle();
  }

  _clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  _scheduleIdle() {
    this._clearIdle();
    if (this.disposed || !this.idleUnloadMs || !this.activeAdapterId) return;
    this.idleTimer = setTimeout(() => {
      if (!this.queue.active && !this.queue.queue.length) {
        void this.unloadAll();
      } else {
        this._scheduleIdle();
      }
    }, this.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  async catalog() {
    return this.discover(this.baseCatalog);
  }

  async resolveModel(modelId, { catalog } = {}) {
    const items = catalog ?? await this.catalog();
    return items.find(item => item.id === modelId) ?? items.find(item => item.id === this.fallbackModelId) ?? items[0] ?? null;
  }

  async _resolveSingleModel(modelId) {
    const raw = this.baseCatalog.find(item => item.id === modelId)
      ?? this.baseCatalog.find(item => item.id === this.fallbackModelId)
      ?? this.baseCatalog[0]
      ?? null;
    if (!raw) return null;
    if (this.discover === discoverCatalog) return inspectModelEntry(raw);
    const items = await this.discover([raw]);
    return items[0] ?? null;
  }

  /** Ultra-fast stat-only health for the active model only (zero /bin/ps, caches positive ready for 30s). */
  async quickHealth(modelId = this.fallbackModelId, options = {}, { fresh = false } = {}) {
    if (this.disposed) return { ready: false, disposed: true, mode: 'disposed' };
    const cacheKey = `${modelId}::${options?.decodeMode ?? 'greedy'}::${options?.allowDownload === true ? 'dl' : 'off'}`;
    if (!fresh) {
      const cached = this.healthCache.get(cacheKey);
      if (cached && this.now() - cached.at < 30000) return { ...cached.report };
    }
    const model = await this._resolveSingleModel(modelId);
    if (!model) return { ready: false, reason: 'no-model' };
    const adapter = this.adapters.get(model.adapter);
    if (!adapter) return { ready: false, reason: 'unknown-adapter' };
    const report = await adapter.health(model, options);
    const result = { ...report, modelId: model.id, adapterId: adapter.id };
    if (result.ready) {
      this.healthCache.set(cacheKey, { at: this.now(), report: result });
    } else {
      this.healthCache.delete(cacheKey);
    }
    return { ...result };
  }

  async health(modelId = this.fallbackModelId, options = {}, { catalog, runtime } = {}) {
    if (this.disposed) return { ready: false, disposed: true, mode: 'disposed' };
    const model = catalog ? await this.resolveModel(modelId, { catalog }) : await this._resolveSingleModel(modelId);
    if (!model) return { ready: false, reason: 'no-model' };
    const adapter = this.adapters.get(model.adapter);
    if (!adapter) return { ready: false, reason: 'unknown-adapter' };
    const [report, rt] = await Promise.all([
      adapter.health(model, options),
      runtime !== undefined ? Promise.resolve(runtime) : this.runtimeStatus()
    ]);
    return { ...report, modelId: model.id, adapterId: adapter.id, runtime: rt };
  }

  async runtimeStatus() {
    if (!this.activeAdapterId) {
      return { state: 'cold', adapterId: null, modelId: null, pid: null, ramMb: null, idleMs: 0, idleUnloadMs: this.idleUnloadMs, lastError: null };
    }
    const adapter = this.adapters.get(this.activeAdapterId);
    const st = adapter?.status() ?? { state: 'cold', pid: null, modelId: null, lastError: null };
    const ramMb = st.pid ? await this.readMemoryMb(st.pid) : null;
    return {
      ...st,
      ramMb,
      idleMs: this.lastUsedAt ? Math.max(0, this.now() - this.lastUsedAt) : 0,
      idleUnloadMs: this.idleUnloadMs
    };
  }

  async _activate(model, signal, options = {}) {
    const adapter = this.adapters.get(model.adapter);
    if (!adapter) fail('INVALID_CONFIG', `Unknown STT adapter: ${model.adapter}`);
    if (this.activeAdapterId && this.activeAdapterId !== adapter.id) {
      const prev = this.adapters.get(this.activeAdapterId);
      await prev?.unload();
      this.activeAdapterId = null;
      this.activeModelId = null;
    }
    await adapter.prepare(model, signal, options);
    this.activeAdapterId = adapter.id;
    this.activeModelId = model.id;
    this.lastUsedAt = this.now();
    this._scheduleIdle();
    return adapter;
  }

  async prepare(modelId, signal, options = {}) {
    checkAbort(signal);
    if (this.disposed) fail('DISPOSED', 'Runtime manager is disposed');
    this._invalidateHealthCache();
    const model = await this.resolveModel(modelId);
    if (!model) fail('MODEL_MISSING', `Unknown model: ${modelId}`);
    const op = this.switchLock.then(() => this._activate(model, signal, options));
    this.switchLock = op.then(() => undefined, () => undefined);
    await op;
    return this.runtimeStatus();
  }

  async unloadAll() {
    this._clearIdle();
    this._invalidateHealthCache();
    const op = this.switchLock.then(async () => {
      await Promise.allSettled([...this.adapters.values()].map(adapter => adapter.unload()));
      this.activeAdapterId = null;
      this.activeModelId = null;
      this.lastUsedAt = 0;
    });
    this.switchLock = op.then(() => undefined, () => undefined);
    await op;
    return this.runtimeStatus();
  }

  transcribe(request, signal) {
    return this.queue.enqueue(request, async (job, jobSignal) => {
      const requestedModelId = job.modelId ?? this.fallbackModelId;
      const model = await this._resolveSingleModel(requestedModelId);
      if (!model) fail('MODEL_MISSING', 'No STT model configured');
      const options = job.options ?? {};

      // Enforce mutual exclusion with any concurrent prepare/unload across both primary and fallback.
      const runCritical = async () => {
        checkAbort(jobSignal);
        const runWithModel = async (targetModel, targetOptions) => {
          checkAbort(jobSignal);
          const adapter = this.adapters.get(targetModel.adapter);
          if (!adapter) fail('INVALID_CONFIG', `Unknown adapter ${targetModel.adapter}`);
          if (this.activeAdapterId && this.activeAdapterId !== adapter.id) {
            await this.adapters.get(this.activeAdapterId)?.unload();
            this.activeAdapterId = null;
            this.activeModelId = null;
          }
          const result = await adapter.transcribe({ ...job, options: targetOptions }, targetModel, jobSignal);
          this.activeAdapterId = adapter.id;
          this.activeModelId = targetModel.id;
          this.lastUsedAt = this.now();
          this._scheduleIdle();
          return result;
        };

        try {
          return await runWithModel(model, options);
        } catch (error) {
          if (jobSignal?.aborted || error?.code === 'ABORTED' || error?.code === 'INVALID_AUDIO' || error?.code === 'AUDIO_TOO_LARGE') {
            throw error;
          }
          // Ensure a failed primary adapter never leaves a live sidecar in RAM before Whisper fallback or exit.
          const failedAdapter = this.adapters.get(model.adapter);
          if (failedAdapter && (failedAdapter.status?.().pid || this.activeAdapterId === failedAdapter.id)) {
            await failedAdapter.unload().catch(() => {});
            if (this.activeAdapterId === failedAdapter.id) {
              this.activeAdapterId = null;
              this.activeModelId = null;
            }
          }
          // Safe fallback to Whisper if another adapter failed
          if (options.fallbackToWhisper !== false && model.id !== this.fallbackModelId) {
            const fallback = await this._resolveSingleModel(this.fallbackModelId);
            if (fallback && fallback.installed) {
              const res = await runWithModel(fallback, { ...options, isFallback: true });
              return { ...res, fallbackFrom: model.id, fallbackReason: String(error?.message ?? error).slice(0, 180) };
            }
          }
          throw error;
        }
      };

      const op = this.switchLock.then(runCritical);
      this.switchLock = op.then(() => undefined, () => undefined);
      return op;
    }, signal);
  }

  async dispose() {
    this.disposed = true;
    this._clearIdle();
    await this.queue.dispose();
    await this.unloadAll();
  }
}
