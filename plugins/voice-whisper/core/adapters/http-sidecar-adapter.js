import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { CoreError, checkAbort, fail } from '../errors.js';
import { allocateLoopbackPort } from './whisper-server-adapter.js';

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new CoreError('ABORTED', 'Operation cancelled')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new CoreError('ABORTED', 'Operation cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reusable loopback HTTP sidecar adapter for Python/Rust/C++ STT engines.
 * Contract:
 *   GET  /health      -> 200 { ok: true, model: string|null, device?: string }
 *   POST /load        -> 200 { ok: true, model: string, loadSeconds?: number }
 *   POST /transcribe  -> 200 { text: string, inferenceSeconds?: number, meta?: object }
 *   POST /unload      -> 200 { ok: true }
 * Auth: Authorization: Bearer <DSH_STT_TOKEN> (passed via env, never argv).
 */
export class HttpSidecarAdapter {
  constructor({
    id,
    displayName,
    scriptPath,
    capabilities = {},
    spawn = nodeSpawn,
    fs = nodeFs,
    fetchImpl = globalThis.fetch,
    startupTimeoutMs = 45000,
    loadTimeoutMs = 180000,
    timeoutMs = 120000,
    killGraceMs = 1500,
    maxOutputBytes = 1048576,
    maxTextChars = 100000,
    resolvePython = (model, options) => {
      if (options?.decodeMode === 'beam-boost' && model?.resolved?.boostPythonPath) return model.resolved.boostPythonPath;
      return model?.resolved?.pythonPath;
    }
  }) {
    this.id = id;
    this.displayName = displayName;
    this.scriptPath = scriptPath;
    this.capabilities = Object.freeze({ prompt: false, boost: false, warmServer: true, cleanMode: false, punctuation: true, ...capabilities });
    this.spawn = spawn;
    this.fs = fs;
    this.fetch = fetchImpl;
    this.startupTimeoutMs = startupTimeoutMs;
    this.loadTimeoutMs = loadTimeoutMs;
    this.timeoutMs = timeoutMs;
    this.killGraceMs = killGraceMs;
    this.maxOutputBytes = maxOutputBytes;
    this.maxTextChars = maxTextChars;
    this.resolvePython = resolvePython;

    this.proc = null;
    this.port = null;
    this.token = null;
    this.pythonPath = null;
    this.offlineEnv = null;
    this.loadedKey = null;
    this.loadedModelId = null;
    this.state = 'cold';
    this.lastError = null;
    this.startedAt = 0;
    this.preparing = null;
    this.stderrTail = '';
  }

  status() {
    return {
      adapterId: this.id,
      state: this.state,
      modelId: this.loadedModelId,
      pid: this.proc?.pid ?? null,
      port: this.port,
      startedAt: this.startedAt,
      lastError: this.lastError
    };
  }

  async health(model, options = {}) {
    const py = this.resolvePython(model, options);
    const check = async (path, exec) => {
      if (!path) return { exists: false, valid: false, reason: 'missing' };
      try {
        const stat = await this.fs.stat(path);
        return { exists: true, valid: stat.isFile() && stat.size > 0 && (!exec || (stat.mode & 0o111) !== 0), size: stat.size };
      } catch (error) {
        return { exists: false, valid: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
      }
    };
    const [pyStat, scriptStat] = await Promise.all([check(py, true), check(this.scriptPath, false)]);
    const cached = Boolean(model?.resolved?.snapshotDir || options?.allowDownload === true);
    const ready = Boolean(pyStat.valid && scriptStat.valid && cached);
    return {
      ready,
      warmAvailable: ready,
      cached,
      python: pyStat,
      script: scriptStat,
      mode: 'warm-sidecar'
    };
  }

  async _requestJson(pathname, body, timeoutMs, signal) {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const res = await this.fetch(`http://127.0.0.1:${this.port}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: reqSignal
    });
    const raw = await res.text();
    if (Buffer.byteLength(raw, 'utf8') > this.maxOutputBytes) fail('OUTPUT_LIMIT', 'Sidecar response exceeds limit');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { fail('INVALID_MODEL_OUTPUT', `Sidecar returned invalid JSON (HTTP ${res.status})`); }
    if (!res.ok || parsed?.ok === false) {
      fail('MODEL_FAILED', String(parsed?.error || `Sidecar HTTP ${res.status}`).slice(0, 220));
    }
    return parsed;
  }

  _buildLoadSpec(model, options = {}) {
    const py = this.resolvePython(model, options);
    const snapshotDir = model?.resolved?.snapshotDir ?? null;
    const allowDownload = options?.allowDownload === true;
    const localFilesOnly = !allowDownload;
    const loadPayload = {
      modelId: model.id,
      hfRepo: model.artifact?.hfRepo,
      revision: model.artifact?.revision ?? null,
      snapshotDir,
      localFilesOnly,
      backend: options?.decodeMode === 'beam-boost' && model.artifact?.boostBackend
        ? model.artifact.boostBackend
        : (model.artifact?.backend ?? null),
      multilingual: Boolean(model.artifact?.multilingual),
      decodeMode: options?.decodeMode ?? 'greedy'
    };
    return { py, snapshotDir, allowDownload, localFilesOnly, loadPayload, loadKey: JSON.stringify({ py, ...loadPayload }) };
  }

  async prepare(model, signal, options = {}) {
    checkAbort(signal);
    const { py, snapshotDir, allowDownload, localFilesOnly, loadPayload, loadKey } = this._buildLoadSpec(model, options);
    if (!py) fail('MODEL_MISSING', `Python runtime for ${model?.name ?? this.id} is not installed`);
    if (!snapshotDir && !allowDownload) {
      fail('MODEL_MISSING', `Local cached weights for ${model?.name ?? this.id} are missing`);
    }
    if (this.proc && this.state === 'warm' && this.loadedKey === loadKey) return;
    if (this.preparing) {
      await this.preparing;
      if (this.proc && this.state === 'warm' && this.loadedKey === loadKey) return;
    }

    const op = (async () => {
      const needRespawn = !this.proc || this.pythonPath !== py || this.offlineEnv !== localFilesOnly;
      if (needRespawn) {
        await this.unload();
        checkAbort(signal);
        this.state = 'starting';
        this.lastError = null;
        this.stderrTail = '';
        const port = await allocateLoopbackPort();
        const token = randomBytes(24).toString('hex');
        const env = {
          ...process.env,
          DSH_STT_TOKEN: token,
          DSH_PARENT_PID: String(process.pid),
          PYTHONNOUSERSITE: '1',
          HF_HUB_DISABLE_TELEMETRY: '1',
          ...(localFilesOnly ? { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } : {})
        };
        let child;
        try {
          child = this.spawn(py, [this.scriptPath, '--host', '127.0.0.1', '--port', String(port), '--parent-pid', String(process.pid)], {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
            windowsHide: true
          });
        } catch {
          this.state = 'error';
          this.lastError = `Could not start ${this.displayName}`;
          fail('SPAWN_FAILED', `Could not start ${this.displayName}`);
        }
        this.proc = child;
        this.port = port;
        this.token = token;
        this.pythonPath = py;
        this.offlineEnv = localFilesOnly;
        this.loadedModelId = model.id;

        let exited = false;
        let exitCode = null;
        child.stdout?.resume();
        child.stderr?.on('data', chunk => {
          this.stderrTail = (this.stderrTail + String(chunk)).slice(-600);
        });
        child.once('error', () => {
          if (this.proc === child) {
            this.state = 'error';
            this.lastError = `${this.displayName} process error`;
          }
        });
        child.once('close', code => {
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
          if (signal?.aborted) { await this.unload(); throw new CoreError('ABORTED', 'Sidecar startup cancelled'); }
          if (exited) {
            this.state = 'error';
            this.lastError = `${this.displayName} exited (${exitCode})`;
            fail('MODEL_FAILED', `${this.displayName} exited before becoming ready (${exitCode})`);
          }
          try {
            const health = await this._requestJson('/health', undefined, 1000, signal);
            if (health?.ok) { ready = true; break; }
          } catch { /* retry */ }
          await waitMs(120, signal);
        }
        if (!ready) {
          await this.unload();
          this.state = 'error';
          this.lastError = `${this.displayName} startup timed out`;
          fail('TIMEOUT', `${this.displayName} startup timed out`);
        }
      }

      // Load requested model inside sidecar
      this.state = 'starting';
      try {
        await this._requestJson('/load', loadPayload, this.loadTimeoutMs, signal);
        this.loadedKey = loadKey;
        this.loadedModelId = model.id;
        this.state = 'warm';
        this.startedAt = Date.now();
        this.lastError = null;
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 220);
        await this.unload().catch(() => {});
        this.state = 'error';
        this.lastError = message;
        throw error;
      }
    })();

    this.preparing = op;
    try { await op; } finally { if (this.preparing === op) this.preparing = null; }
  }

  async transcribe(job, model, signal) {
    checkAbort(signal);
    const options = job.options ?? {};
    const { loadKey } = this._buildLoadSpec(model, options);
    const wasWarm = Boolean(this.proc && this.state === 'warm' && this.loadedKey === loadKey);
    const loadStarted = performance.now();
    await this.prepare(model, signal, options);
    const loadSeconds = wasWarm ? 0 : Math.round(performance.now() - loadStarted) / 1000;
    checkAbort(signal);
    const inferStarted = performance.now();
    const payload = {
      audioBase64: job.audioBase64 ?? job.bytes.toString('base64'),
      audioSeconds: job.audioSeconds,
      language: job.language,
      hints: job.hints ?? [],
      prompt: job.prompt ?? '',
      decodeMode: options.decodeMode ?? 'greedy',
      boostWeight: Number.isFinite(options.boostWeight) ? options.boostWeight : 2.0,
      beamSize: Number.isSafeInteger(options.beamSize) ? options.beamSize : 4,
      ...(Number.isSafeInteger(options.maxHints) ? { maxHints: options.maxHints } : {}),
      cleanMode: Boolean(options.cleanMode),
      gigaamLanguage: options.gigaamLanguage ?? 'auto'
    };
    const res = await this._requestJson('/transcribe', payload, this.timeoutMs, signal);
    const text = typeof res?.text === 'string' ? res.text.trim() : undefined;
    if (typeof text !== 'string' || text.length > this.maxTextChars || /\u0000/.test(text)) {
      fail('INVALID_MODEL_OUTPUT', `${this.displayName} returned invalid transcript text`);
    }
    const wallInferSeconds = (performance.now() - inferStarted) / 1000;
    const inferenceSeconds = Number.isFinite(res?.inferenceSeconds) && res.inferenceSeconds >= 0
      ? res.inferenceSeconds
      : wallInferSeconds;
    return {
      text,
      audioSeconds: job.audioSeconds,
      rmsDb: job.rmsDb,
      peakDb: job.peakDb,
      loadSeconds,
      coldLoad: loadSeconds > 0.05,
      inferenceSeconds,
      adapterId: this.id,
      modelId: model.id,
      warm: true,
      meta: res.meta ?? {}
    };
  }

  async unload() {
    const child = this.proc;
    const port = this.port;
    const token = this.token;
    this.proc = null;
    this.port = null;
    this.token = null;
    this.pythonPath = null;
    this.offlineEnv = null;
    this.loadedKey = null;
    this.loadedModelId = null;
    this.startedAt = 0;
    this.state = 'cold';
    if (!child) return;
    if (port && token) {
      try {
        await this.fetch(`http://127.0.0.1:${port}/unload`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(800)
        });
      } catch { /* proceed to SIGTERM */ }
    }
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(killTimer); resolve(); } };
      child.once('close', finish);
      child.once('exit', finish);
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(); }, this.killGraceMs);
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
  }
}
