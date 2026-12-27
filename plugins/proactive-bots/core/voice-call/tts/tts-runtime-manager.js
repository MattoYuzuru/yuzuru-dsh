/**
 * Dedicated Warm Local TTS Sidecar Runtime Manager (`tts-runtime-manager.js`).
 *
 * Completely independent of `@local/dsh-voice-whisper`'s single-STT-process lock so
 * STT + Local TTS can coexist cleanly during live Voice Calls while strictly enforcing:
 *  - `RamGuard` safe unified-memory budget check before loading any local model
 *  - Loopback-only `127.0.0.1` binding with random Bearer token in env `DSH_TTS_TOKEN`
 *  - Optional `HF_HUB_OFFLINE=1` pinned local snapshots
 *  - Idle auto-unload (300s default after hangup / last synthesis)
 *  - Clean `dispose()` with zero orphan child processes
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { RamGuard } from '../ram-guard.js';
import { sileroSpeechText } from './silero-text.js';
import { getTtsEngineMeta } from './tts-catalog.js';

const DEFAULT_SCRIPT_PATH = fileURLToPath(new URL('./sidecars/mlx_tts_server.py', import.meta.url));
const SAMPLE_RATE = 24000;

// An offline voice process needs OS paths and model cache settings. It
// should not inherit the host's provider credentials or unrelated accounts.
const OFFLINE_ENV = [
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP',
  'SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'TORCH_HOME',
  'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'TRANSFORMERS_CACHE',
  'MLX_METAL_PREALLOCATE', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS',
];

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('TTS operation cancelled'), { code: 'ABORTED' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('TTS operation cancelled'), { code: 'ABORTED' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultPythonCandidates() {
  const home = homedir();
  const pathDirs = String(process.env.PATH ?? '').split(':').filter(Boolean);
  const pathPythons = ['python3', 'python'].flatMap(name => pathDirs.map(dir => join(dir, name)));
  return [
    process.env.DSH_TTS_PYTHON,
    join(home, '.local/share/dsh-proactive-bots/tts-venv/bin/python3'),
    ...pathPythons,
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ].filter(Boolean);
}

async function resolveCachedHfSnapshot(fsApi, hfRepo) {
  if (!hfRepo || typeof hfRepo !== 'string' || !hfRepo.includes('/')) return null;
  if (typeof fsApi?.readdir !== 'function') return null;
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  const hubDir = process.env.HF_HUB_CACHE || process.env.HUGGINGFACE_HUB_CACHE ||
    join(process.env.HF_HOME || join(cache, 'huggingface'), 'hub');
  const folder = `models--${hfRepo.replace(/\//g, '--')}`;
  const snapsRoot = join(hubDir, folder, 'snapshots');
  try {
    const entries = await fsApi.readdir(snapsRoot);
    for (const name of entries) {
      if (!name || name.startsWith('.')) continue;
      const full = join(snapsRoot, name);
      try {
        const st = await fsApi.stat(full);
        if (st.isDirectory()) return full;
      } catch {}
    }
  } catch {
    // not cached locally
  }
  return null;
}

// Silero uses PyTorch and can have a separate Python environment. Keep
// its opt-in model package out of the hub and away from the MLX runtime.
const sileroHome = () => join(homedir(), '.local/share/dsh-proactive-bots/silero-ru-v5.6');
const sileroModel = () => join(sileroHome(), 'v5_6_ru.pt');

async function resolveLocalWeights(fsApi, meta) {
  if (meta.backend === 'mlx-audio') return resolveCachedHfSnapshot(fsApi, meta.hfRepo);
  if (meta.backend !== 'silero-v5') return null;
  const installed = await fsApi.stat(sileroModel()).catch(() => null);
  // A size check only helps readiness. The sidecar verifies SHA-256 on the
  // open file *before* importing the executable PyTorch package.
  if (installed?.isFile() && installed.size === 147664410) return sileroModel();
  // torch.hub.load may download both a repository and weights even with
  // HF_HUB_OFFLINE set. Offline use is limited to already cached packages.
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  const hub = join(process.env.TORCH_HOME || join(cache, 'torch'), 'hub');
  for (const branch of ['master', 'main']) {
    const path = join(hub, `snakers4_silero-models_${branch}`, 'src/silero/model/v5_ru.pt');
    const stat = await fsApi.stat(path).catch(() => null);
    if (stat?.isFile() && stat.size > 0) return path;
  }
  return null;
}

export class TtsRuntimeManager {
  /**
   * @param {{
   *   ramGuard?: RamGuard,
   *   scriptPath?: string,
   *   pythonPath?: string | null,
   *   localFilesOnly?: boolean,
   *   idleUnloadMs?: number,
   *   startupTimeoutMs?: number,
   *   loadTimeoutMs?: number,
   *   synthTimeoutMs?: number,
   *   killGraceMs?: number,
   *   spawn?: Function,
   *   fs?: typeof nodeFs,
   *   fetchImpl?: Function,
   *   allocatePort?: () => Promise<number>,
   *   now?: () => number
   * }} [options]
   */
  constructor({
    ramGuard = null,
    scriptPath = DEFAULT_SCRIPT_PATH,
    pythonPath = null,
    localFilesOnly = true,
    idleUnloadMs = 300_000,
    startupTimeoutMs = 20_000,
    loadTimeoutMs = 90_000,
    synthTimeoutMs = 30_000,
    killGraceMs = 1_500,
    spawn = nodeSpawn,
    fs = nodeFs,
    fetchImpl = null,
    allocatePort = allocateLoopbackPort,
    now = Date.now,
  } = {}) {
    this.ramGuard = ramGuard ?? new RamGuard();
    this.scriptPath = scriptPath;
    this.configuredPythonPath = pythonPath;
    this.localFilesOnly = Boolean(localFilesOnly);
    this.idleUnloadMs = Math.max(0, Number(idleUnloadMs) || 300_000);
    this.startupTimeoutMs = startupTimeoutMs;
    this.loadTimeoutMs = loadTimeoutMs;
    this.synthTimeoutMs = synthTimeoutMs;
    this.killGraceMs = killGraceMs;
    this.spawn = spawn;
    this.fs = fs;
    this.fetchImpl = fetchImpl;
    this.allocatePort = allocatePort;
    this.now = now;

    this.proc = null;
    this.port = null;
    this.token = null;
    this.pythonPath = null;
    this.loadedEngineId = null;
    this.loadedKey = null;
    this.state = 'cold';
    this.lastUsedAt = 0;
    this.lastError = null;
    this.idleTimer = null;
    this.preparing = null;
    this.disposed = false;
  }

  _fetch(url, init) {
    const fetcher = this.fetchImpl ?? globalThis.fetch;
    return fetcher(url, { ...init, redirect: 'error' });
  }

  status() {
    return {
      state: this.state,
      engineId: this.loadedEngineId,
      pid: this.proc?.pid ?? null,
      port: this.port,
      idleMs: this.lastUsedAt ? Math.max(0, this.now() - this.lastUsedAt) : 0,
      idleUnloadMs: this.idleUnloadMs,
      lastError: this.lastError,
      disposed: this.disposed,
    };
  }

  _clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleIdleUnload(customMs = null) {
    this._clearIdle();
    const delay = customMs !== null ? Math.max(0, Number(customMs)) : this.idleUnloadMs;
    if (this.disposed || !delay || !this.proc) return;
    this.idleTimer = setTimeout(() => {
      void this.unload();
    }, delay);
    this.idleTimer.unref?.();
  }

  async resolvePythonExecutable(snapshot = null) {
    const candidates = this.configuredPythonPath
      ? [this.configuredPythonPath]
      : defaultPythonCandidates();
    if (snapshot === sileroModel()) candidates.unshift(join(sileroHome(), 'venv/bin/python3'));
    for (const candidate of candidates) {
      try {
        const stat = await this.fs.stat(candidate);
        if (stat.isFile() && (stat.mode & 0o111) !== 0) return candidate;
      } catch {
        // try next
      }
    }
    return null;
  }

  async health(engineId = 'local-qwen3-tts-voicedesign') {
    if (this.disposed) return { ready: false, reason: 'disposed' };
    const meta = getTtsEngineMeta(engineId);
    if (!meta || meta.location !== 'local') {
      return { ready: false, reason: 'not-local-engine' };
    }
    const [scriptOk, cachedSnapshot] = await Promise.all([
      this.fs.stat(this.scriptPath).then(s => s.isFile() && s.size > 0).catch(() => false),
      resolveLocalWeights(this.fs, meta),
    ]);
    const py = await this.resolvePythonExecutable(cachedSnapshot);
    const weightsReady = !this.localFilesOnly || Boolean(cachedSnapshot);
    return {
      ready: Boolean(py && scriptOk && weightsReady),
      pythonPath: py,
      scriptReady: scriptOk,
      weightsReady,
      offlineRussianPack: cachedSnapshot === sileroModel(),
      snapshotDir: cachedSnapshot,
      warm: this.state === 'warm' && this.loadedEngineId === engineId,
      ramMb: meta.ramMb,
    };
  }

  async _requestJson(pathname, body, timeoutMs, signal) {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const res = await this._fetch(`http://127.0.0.1:${this.port}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: reqSignal,
    });
    const raw = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Local TTS sidecar invalid JSON (HTTP ${res.status})`);
    }
    if (!res.ok || parsed?.ok === false) {
      throw new Error(String(parsed?.error || `Local TTS sidecar HTTP ${res.status}`).slice(0, 220));
    }
    return parsed;
  }

  /**
   * Enforce RamGuard and prepare (spawn + load) a local TTS engine.
   */
  async prepare(engineId, signal = undefined, {
    sttModelId = 'gigaam-dev',
    activeSttRamMb = null,
    localFilesOnly = this.localFilesOnly,
    snapshotDir = null,
  } = {}) {
    signal?.throwIfAborted?.();
    if (this.disposed) {
      throw Object.assign(new Error('TtsRuntimeManager is disposed'), { code: 'DISPOSED' });
    }
    const meta = getTtsEngineMeta(engineId);
    if (!meta || meta.location !== 'local') {
      throw Object.assign(new Error(`Unknown local TTS engine: ${engineId}`), { code: 'INVALID_ENGINE' });
    }

    // 1. Enforce the RAM Guard safe budget BEFORE spawning or loading weights!
    const ramCheck = await this.ramGuard.check({
      ttsEngineId: meta.id,
      sttModelId,
      activeSttRamMb,
    });
    if (!ramCheck.allowed) {
      const err = new Error(ramCheck.recommendation);
      err.code = 'RAM_BUDGET_EXCEEDED';
      err.ramCheck = ramCheck;
      throw err;
    }

    const resolvedSnap = snapshotDir ?? await resolveLocalWeights(this.fs, meta);
    if (resolvedSnap === sileroModel()) localFilesOnly = true;
    const py = await this.resolvePythonExecutable(resolvedSnap);
    if (!py) {
      const err = new Error(`Python runtime unavailable for local TTS engine ${meta.id}`);
      err.code = 'LOCAL_TTS_UNAVAILABLE';
      throw err;
    }

    signal?.throwIfAborted?.();

    const loadPayload = {
      modelId: meta.id,
      backend: meta.backend,
      hfRepo: meta.hfRepo,
      snapshotDir: resolvedSnap,
      localFilesOnly: Boolean(localFilesOnly),
    };
    const loadKey = JSON.stringify({ py, ...loadPayload });

    if (this.proc && this.state === 'warm' && this.loadedKey === loadKey) {
      this.lastUsedAt = this.now();
      this.scheduleIdleUnload();
      return { status: this.status(), ramCheck };
    }

    while (this.preparing) {
      try {
        await this.preparing;
      } catch {
        // Ignore prior failed prepare; re-evaluate state below
      }
      signal?.throwIfAborted?.();
      if (this.proc && this.state === 'warm' && this.loadedKey === loadKey) {
        this.lastUsedAt = this.now();
        this.scheduleIdleUnload();
        return { status: this.status(), ramCheck };
      }
    }

    const op = (async () => {
      const needSpawn = !this.proc || this.pythonPath !== py || this.offlineProcess !== Boolean(localFilesOnly);
      if (needSpawn) {
        await this.unload();
        signal?.throwIfAborted?.();
        this.lastError = null;
        const port = await this.allocatePort();
        signal?.throwIfAborted?.();
        if (this.disposed) throw new Error('TTS runtime disposed');
        this.state = 'starting';
        const token = randomBytes(24).toString('hex');
        const env = {
          ...(localFilesOnly
            ? Object.fromEntries(OFFLINE_ENV.filter(key => process.env[key] != null).map(key => [key, process.env[key]]))
            : process.env),
          DSH_TTS_TOKEN: token,
          DSH_PARENT_PID: String(process.pid),
          PYTHONNOUSERSITE: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          HF_HUB_DISABLE_TELEMETRY: '1',
          ...(localFilesOnly ? { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } : {}),
        };
        const child = this.spawn(
          py,
          [this.scriptPath, '--host', '127.0.0.1', '--port', String(port), '--parent-pid', String(process.pid)],
          {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
            windowsHide: true,
          },
        );
        this.proc = child;
        this.offlineProcess = Boolean(localFilesOnly);
        this.port = port;
        this.token = token;
        this.pythonPath = py;
        this.loadedEngineId = meta.id;

        let exited = false;
        let exitCode = null;
        child.stdout?.resume?.();
        child.stderr?.resume?.();
        child.once('error', () => { exited = true; });
        child.once('close', (code) => {
          exited = true;
          exitCode = code;
          if (this.proc === child) {
            this.proc = null;
            this.port = null;
            this.token = null;
            this.loadedKey = null;
            if (this.state === 'warm') this.state = 'cold';
          }
        });

        const deadline = performance.now() + this.startupTimeoutMs;
        let ready = false;
        while (performance.now() < deadline) {
          if (signal?.aborted) {
            await this.unload();
            throw Object.assign(new Error('Local TTS startup cancelled'), { code: 'ABORTED' });
          }
          if (exited) {
            this.state = 'error';
            this.lastError = `Local TTS sidecar exited (${exitCode})`;
            throw new Error(this.lastError);
          }
          try {
            const h = await this._requestJson('/health', undefined, 1000, signal);
            if (h?.ok) { ready = true; break; }
          } catch {
            // retry until ready
          }
          try {
            await waitMs(100, signal);
          } catch (error) {
            if (this.proc === child) await this.unload();
            throw error;
          }
        }
        if (!ready) {
          await this.unload();
          this.state = 'error';
          this.lastError = 'Local TTS sidecar startup timed out';
          throw new Error(this.lastError);
        }
      }

      this.state = 'starting';
      try {
        await this._requestJson('/load', loadPayload, this.loadTimeoutMs, signal);
        this.loadedKey = loadKey;
        this.loadedEngineId = meta.id;
        this.state = 'warm';
        this.lastUsedAt = this.now();
        this.lastError = null;
        this.scheduleIdleUnload();
      } catch (error) {
        const rawErr = String(error?.message ?? error);
        this.lastError = (this.token ? rawErr.replaceAll(this.token, '[REDACTED]') : rawErr).slice(0, 220);
        await this.unload().catch(() => {});
        this.state = 'error';
        throw error;
      }
    })();

    this.preparing = op;
    try {
      await op;
    } finally {
      if (this.preparing === op) this.preparing = null;
    }
    return { status: this.status(), ramCheck };
  }

  /**
   * Stream 24 kHz mono PCM16 base64 chunks from the warm local TTS sidecar.
   */
  async *synthesizeStream({
    text,
    engineId = 'local-qwen3-tts-1.7b',
    voice = null,
    language = 'ru',
    style = null,
    speed = 1.0,
    sttModelId = 'gigaam-dev',
    activeSttRamMb = null,
    localFilesOnly = this.localFilesOnly,
    signal = undefined,
  }) {
    signal?.throwIfAborted?.();
    const raw = String(text ?? '').trim();
    if (!raw) return;
    const cleanText = engineId === 'local-silero-v5' ? sileroSpeechText(raw) : raw;
    if (!cleanText) return;

    await this.prepare(engineId, signal, { sttModelId, activeSttRamMb, localFilesOnly });
    signal?.throwIfAborted?.();

    const meta = getTtsEngineMeta(engineId);
    const chosenVoice = voice || meta?.defaultVoice || 'default';
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.synthTimeoutMs)])
      : AbortSignal.timeout(this.synthTimeoutMs);

    const res = await this._fetch(`http://127.0.0.1:${this.port}/synthesize`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        modelId: engineId,
        text: cleanText,
        voice: chosenVoice,
        language,
        style,
        speed,
        format: 'pcm16',
      }),
      signal: reqSignal,
    });

    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Local TTS synthesize HTTP ${res.status}`);
    }

    const reader = res.body?.getReader?.();
    let chunkIndex = 0;

    if (!reader) {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      const evenLen = buf.length - (buf.length % 2);
      if (evenLen > 0) {
        const frame = buf.subarray(0, evenLen);
        yield {
          audioBase64: frame.toString('base64'),
          format: 'pcm16',
          sampleRate: SAMPLE_RATE,
          channels: 1,
          chunkIndex: 0,
          durationMs: Math.max(1, Math.round((frame.length / (SAMPLE_RATE * 2)) * 1000)),
          engineId,
          voice: chosenVoice,
        };
      }
      this.lastUsedAt = this.now();
      this.scheduleIdleUnload();
      return;
    }

    let carry = Buffer.alloc(0);
    const onAbort = () => { reader.cancel().catch(() => {}); };
    reqSignal.addEventListener('abort', onAbort, { once: true });

    try {
      while (true) {
        reqSignal.throwIfAborted?.();
        const { value, done } = await reader.read();
        reqSignal.throwIfAborted();
        if (done) break;
        const incoming = Buffer.from(value);
        const combined = carry.length > 0 ? Buffer.concat([carry, incoming]) : incoming;
        const evenLen = combined.length - (combined.length % 2);
        if (evenLen > 0) {
          const frame = combined.subarray(0, evenLen);
          carry = combined.subarray(evenLen);
          yield {
            audioBase64: frame.toString('base64'),
            format: 'pcm16',
            sampleRate: SAMPLE_RATE,
            channels: 1,
            chunkIndex: chunkIndex++,
            durationMs: Math.max(1, Math.round((frame.length / (SAMPLE_RATE * 2)) * 1000)),
            engineId,
            voice: chosenVoice,
          };
        } else {
          carry = combined;
        }
      }
    } finally {
      reqSignal.removeEventListener('abort', onAbort);
      reader.releaseLock?.();
      this.lastUsedAt = this.now();
      this.scheduleIdleUnload();
    }
  }

  /**
   * Unload weights cleanly (`/unload` -> `SIGTERM` -> `SIGKILL` escalation) so zero orphans remain.
   */
  async unload() {
    this._clearIdle();
    const child = this.proc;
    const port = this.port;
    const token = this.token;
    this.proc = null;
    this.port = null;
    this.token = null;
    this.pythonPath = null;
    this.loadedEngineId = null;
    this.loadedKey = null;
    this.state = 'cold';
    if (!child) return;

    if (port && token) {
      try {
        await this._fetch(`http://127.0.0.1:${port}/unload`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(800),
        });
      } catch {
        // Proceed straight to SIGTERM
      }
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(killTimer);
          resolve();
        }
      };
      child.once('close', done);
      child.once('exit', done);
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        done();
      }, this.killGraceMs);
      killTimer.unref?.();
      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  async dispose() {
    this.disposed = true;
    await this.unload();
  }
}
