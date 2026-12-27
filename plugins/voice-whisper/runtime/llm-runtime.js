import { spawn as nodeSpawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { CoreError, checkAbort, fail } from '../core/errors.js';
import { killProcessGroup, registerChildGuard } from '../core/process-guard.js';
import { allocateLoopbackPort } from '../core/adapters/whisper-server-adapter.js';
import { buildPostProcessMessages, validatePolishedOutput, splitIntoChunks, POST_PROCESS_LIMITS } from '../core/post-processor.js';

const EMBEDDING_MODEL_RE = /(?:embed|bge-|rerank|nomic-embed|mxbai)/i;
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_LLAMA_SERVER = '/opt/homebrew/bin/llama-server';

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new CoreError('ABORTED', 'Operation cancelled')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new CoreError('ABORTED', 'Operation cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Local LLM post-processing runtime supporting:
 *  - Ollama (reuses running daemon with explicit keep_alive and think: false)
 *  - Managed single-instance llama-server sidecar (with --reasoning-budget 0 and idle auto-unload)
 */
export class LocalLlmRuntime {
  constructor({
    ollamaUrl = DEFAULT_OLLAMA_URL,
    llamaServerPath = DEFAULT_LLAMA_SERVER,
    fetchImpl = globalThis.fetch,
    spawn = nodeSpawn,
    fs = nodeFs,
    timeoutMs = 30000,
    startupTimeoutMs = 30000,
    killGraceMs = 1500,
    idleUnloadMs = 5 * 60 * 1000,
    spawnWatchdog = null,
    dshLlmPolish = null,
    hasDshLlm = null
  } = {}) {
    this.ollamaUrl = ollamaUrl.replace(/\/+$/, '');
    this.llamaServerPath = llamaServerPath;
    this.fetch = fetchImpl;
    this.spawn = spawn;
    this.fs = fs;
    this.timeoutMs = timeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.killGraceMs = killGraceMs;
    this.idleUnloadMs = idleUnloadMs;
    this.spawnWatchdog = spawnWatchdog;
    this.dshLlmPolish = typeof dshLlmPolish === 'function' ? dshLlmPolish : null;
    this.hasDshLlm = typeof hasDshLlm === 'function' ? hasDshLlm : () => Boolean(this.dshLlmPolish);

    this.llamaProc = null;
    this.llamaPort = null;
    this.llamaModelPath = null;
    this.llamaState = 'cold';
    this.llamaIdleTimer = null;
    this.llamaGen = 0;
    this._llamaCleanup = null;
    this.lastError = null;
    this.disposed = false;
  }

  _clearLlamaIdle() {
    if (this.llamaIdleTimer) { clearTimeout(this.llamaIdleTimer); this.llamaIdleTimer = null; }
  }

  _scheduleLlamaIdle(ms = this.idleUnloadMs) {
    this._clearLlamaIdle();
    if (this.disposed || !ms || !this.llamaProc) return;
    const gen = this.llamaGen;
    this.llamaIdleTimer = setTimeout(() => { void this.unloadLlama(gen); }, ms);
    this.llamaIdleTimer.unref?.();
  }

  async inspectOllama(signal) {
    try {
      const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500);
      const [tagsRes, psRes] = await Promise.all([
        this.fetch(`${this.ollamaUrl}/api/tags`, { signal: reqSignal }),
        this.fetch(`${this.ollamaUrl}/api/ps`, { signal: reqSignal }).catch(() => null)
      ]);
      if (!tagsRes.ok) return { available: false, models: [], running: [] };
      const tags = await tagsRes.json();
      const models = (tags?.models ?? [])
        .filter(m => typeof m?.name === 'string' && !EMBEDDING_MODEL_RE.test(m.name))
        .map(m => ({ name: m.name, sizeMb: m.size ? Math.round(m.size / 1048576) : null }));
      let running = [];
      if (psRes?.ok) {
        const ps = await psRes.json();
        running = (ps?.models ?? []).map(m => ({
          name: m.name,
          sizeVramMb: m.size_vram ? Math.round(m.size_vram / 1048576) : (m.size ? Math.round(m.size / 1048576) : null),
          expiresAt: m.expires_at ?? null
        }));
      }
      return { available: true, models, running };
    } catch {
      return { available: false, models: [], running: [] };
    }
  }

  async inspectLlamaServer() {
    try {
      const stat = await this.fs.stat(this.llamaServerPath);
      const available = stat.isFile() && (stat.mode & 0o111) !== 0;
      return { available, state: this.llamaState, modelPath: this.llamaModelPath, pid: this.llamaProc?.pid ?? null };
    } catch {
      return { available: false, state: 'cold', modelPath: null, pid: null };
    }
  }

  async status(signal) {
    const [ollama, llamaServer] = await Promise.all([this.inspectOllama(signal), this.inspectLlamaServer()]);
    return { ollama, llamaServer, dshLlm: { available: Boolean(this.hasDshLlm()) }, lastError: this.lastError };
  }

  async _ensureLlamaServer(ggufPath, signal) {
    checkAbort(signal);
    if (this.disposed) fail('DISPOSED', 'Local LLM runtime is disposed');
    const trimmed = typeof ggufPath === 'string' ? ggufPath.trim() : '';
    if (!trimmed || !isAbsolute(trimmed) || trimmed.includes('\0') || !trimmed.toLowerCase().endsWith('.gguf')) {
      fail('INVALID_CONFIG', 'A valid absolute .gguf model path is required for llama-server');
    }
    try {
      const st = await this.fs.stat(trimmed);
      if (!st.isFile() || st.size <= 0) fail('MODEL_MISSING', 'GGUF model file is missing or empty');
    } catch (error) {
      if (error instanceof CoreError) throw error;
      fail('MODEL_MISSING', 'GGUF model file is missing or unreadable');
    }
    if (this.llamaProc && this.llamaState === 'warm' && this.llamaModelPath === trimmed) {
      this._clearLlamaIdle();
      return;
    }
    await this.unloadLlama();
    checkAbort(signal);
    if (this.disposed) fail('DISPOSED', 'Local LLM runtime is disposed');
    const gen = ++this.llamaGen;
    this.llamaState = 'starting';
    const port = await allocateLoopbackPort();
    if (gen !== this.llamaGen || this.disposed) fail('ABORTED', 'llama-server startup superseded');
    const argv = ['-m', trimmed, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', '4096', '--reasoning-budget', '0', '-ngl', '99'];
    let child;
    try {
      child = this.spawn(this.llamaServerPath, argv, {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch {
      this.llamaState = 'error';
      fail('SPAWN_FAILED', 'Could not start llama-server');
    }
    this.llamaProc = child;
    this.llamaPort = port;
    this.llamaModelPath = trimmed;
    this._llamaCleanup = registerChildGuard(child, {
      isRealProcess: this.spawn === nodeSpawn,
      spawnWatchdog: this.spawnWatchdog
    });
    let exited = false;
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('close', () => {
      exited = true;
      if (this.llamaProc === child) {
        this._llamaCleanup?.();
        this._llamaCleanup = null;
        this.llamaProc = null;
        this.llamaPort = null;
        this.llamaState = 'cold';
      }
    });

    const deadline = performance.now() + this.startupTimeoutMs;
    while (performance.now() < deadline) {
      if (signal?.aborted || gen !== this.llamaGen || this.disposed) {
        await this.unloadLlama(gen);
        throw new CoreError('ABORTED', 'llama-server startup cancelled');
      }
      if (exited) { this.llamaState = 'error'; fail('MODEL_FAILED', 'llama-server exited before becoming ready'); }
      try {
        const res = await this.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          if (gen !== this.llamaGen || this.disposed) {
            await this.unloadLlama(gen);
            throw new CoreError('ABORTED', 'llama-server startup superseded');
          }
          this.llamaState = 'warm';
          return;
        }
      } catch { /* retry */ }
      await waitMs(120, signal);
    }
    await this.unloadLlama(gen);
    fail('TIMEOUT', 'llama-server startup timed out');
  }

  async warmUp({ backend = 'ollama', model = 'qwen3.5:4b', ggufPath = '', keepAlive = '5m' } = {}, signal) {
    checkAbort(signal);
    if (backend === 'llama-server') {
      await this._ensureLlamaServer(ggufPath, signal);
      this._scheduleLlamaIdle(parseKeepAliveMs(keepAlive, this.idleUnloadMs));
      return this.status(signal);
    }
    if (backend === 'ollama' && model) {
      const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000);
      const res = await this.fetch(`${this.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: '', keep_alive: keepAlive === '0' ? '2m' : keepAlive }),
        signal: reqSignal
      });
      if (!res.ok) fail('MODEL_FAILED', `Ollama warm-up returned HTTP ${res.status}`);
      return this.status(signal);
    }
    return this.status(signal);
  }

  async _polishSingle({ input, mode, backend, model, ggufPath, keepAlive, terms, contextText, chatContext, projectTitle }, signal) {
    const messages = buildPostProcessMessages({ text: input, mode, terms, contextText, chatContext, projectTitle });
    const numPredict = Math.min(2400, Math.max(128, Math.ceil(input.length * 1.15)));
    const effectiveTimeout = Math.max(this.timeoutMs, Math.min(180000, 15000 + input.length * 20));
    let candidate = '';
    let tokensPerSec = null;
    let evalTokens = null;

    if (backend === 'ollama') {
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(effectiveTimeout)])
        : AbortSignal.timeout(effectiveTimeout);
      const res = await this.fetch(`${this.ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          think: false,
          keep_alive: keepAlive === '0' ? 0 : keepAlive,
          options: { temperature: 0, num_predict: numPredict }
        }),
        signal: reqSignal
      });
      if (!res.ok) fail('MODEL_FAILED', `Ollama returned HTTP ${res.status}`);
      const data = await res.json();
      candidate = data?.message?.content ?? '';
      if (Number.isFinite(data?.eval_count) && Number.isFinite(data?.eval_duration) && data.eval_duration > 0) {
        evalTokens = data.eval_count;
        tokensPerSec = Math.round((data.eval_count / (data.eval_duration / 1e9)) * 10) / 10;
      }
    } else if (backend === 'llama-server') {
      await this._ensureLlamaServer(ggufPath, signal);
      const activeGen = this.llamaGen;
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(effectiveTimeout)])
        : AbortSignal.timeout(effectiveTimeout);
      const res = await this.fetch(`http://127.0.0.1:${this.llamaPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages,
          temperature: 0,
          max_tokens: numPredict,
          stream: false
        }),
        signal: reqSignal
      });
      if (!res.ok) fail('MODEL_FAILED', `llama-server returned HTTP ${res.status}`);
      const data = await res.json();
      candidate = data?.choices?.[0]?.message?.content ?? '';
      if (Number.isFinite(data?.timings?.predicted_per_second)) {
        tokensPerSec = Math.round(data.timings.predicted_per_second * 10) / 10;
      }
      if (Number.isFinite(data?.usage?.completion_tokens)) evalTokens = data.usage.completion_tokens;
      if (keepAlive === '0') await this.unloadLlama(activeGen);
      else if (this.llamaGen === activeGen) this._scheduleLlamaIdle(parseKeepAliveMs(keepAlive, this.idleUnloadMs));
    } else if (backend === 'dsh-llm') {
      if (!this.dshLlmPolish || !this.hasDshLlm()) {
        return { text: input, applied: false, changed: false, succeeded: false, fallbackReason: 'dsh-llm-unavailable', tokensPerSec: null, evalTokens: null };
      }
      const res = await this.dshLlmPolish({ messages, model, maxTokens: numPredict, timeoutMs: effectiveTimeout }, signal);
      candidate = res?.text ?? '';
      evalTokens = Number.isFinite(res?.evalTokens) ? res.evalTokens : null;
    } else {
      fail('INVALID_CONFIG', `Unknown post-process backend: ${backend}`);
    }

    const validated = validatePolishedOutput(input, candidate, mode);
    return { ...validated, tokensPerSec, evalTokens };
  }

  async polish({
    text,
    mode = 'clean',
    backend = 'ollama',
    model = 'qwen3.5:4b',
    ggufPath = '',
    keepAlive = '5m',
    terms = [],
    contextText = '',
    chatContext = '',
    projectTitle = '',
    chunkThreshold = 0,
    maxChunkChars = 1100
  }, signal) {
    checkAbort(signal);
    const input = String(text ?? '').trim();
    if (!input || mode === 'off') {
      return { text: input, rawText: input, attempted: false, applied: false, changed: false, succeeded: false, fallbackReason: mode === 'off' ? 'disabled' : 'empty-input', latencyMs: 0 };
    }
    if (input.length > POST_PROCESS_LIMITS.maxInputChars) {
      return { text: input, rawText: input, attempted: false, applied: false, changed: false, succeeded: false, fallbackReason: 'input-too-long', latencyMs: 0 };
    }

    const started = performance.now();
    try {
      const chunks = chunkThreshold > 0 && input.length > chunkThreshold ? splitIntoChunks(input, maxChunkChars) : [input];
      if (chunks.length === 1) {
        const res = await this._polishSingle({ input, mode, backend, model, ggufPath, keepAlive, terms, contextText, chatContext, projectTitle }, signal);
        this.lastError = res.fallbackReason ? `Fallback: ${res.fallbackReason}` : null;
        return {
          text: res.text,
          rawText: input,
          attempted: true,
          applied: res.applied,
          changed: res.changed ?? res.applied,
          succeeded: res.succeeded ?? !res.fallbackReason,
          fallbackReason: res.fallbackReason,
          latencyMs: Math.round(performance.now() - started),
          tokensPerSec: res.tokensPerSec,
          evalTokens: res.evalTokens,
          chunks: 1,
          backend,
          model: backend === 'ollama' ? model : ggufPath
        };
      }

      const outputs = [];
      let anyApplied = false;
      let fallbackCount = 0;
      let lastFallback = null;
      let totalTokens = 0;
      const tpsValues = [];
      for (const chunk of chunks) {
        checkAbort(signal);
        const res = await this._polishSingle({ input: chunk, mode, backend, model, ggufPath, keepAlive, terms, contextText, chatContext, projectTitle }, signal);
        outputs.push(res.text);
        if (res.applied) anyApplied = true;
        if (res.fallbackReason) { fallbackCount++; lastFallback = res.fallbackReason; }
        if (res.evalTokens) totalTokens += res.evalTokens;
        if (res.tokensPerSec) tpsValues.push(res.tokensPerSec);
      }
      const joined = outputs.join(mode === 'structured' ? '\n\n' : ' ').trim();
      const allFailed = fallbackCount === chunks.length;
      this.lastError = allFailed ? `Fallback: ${lastFallback}` : null;
      return {
        text: joined,
        rawText: input,
        attempted: true,
        applied: anyApplied,
        changed: joined !== input,
        succeeded: !allFailed,
        partialFallbackCount: fallbackCount,
        fallbackReason: allFailed ? lastFallback : null,
        latencyMs: Math.round(performance.now() - started),
        tokensPerSec: tpsValues.length ? Math.round((tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length) * 10) / 10 : null,
        evalTokens: totalTokens || null,
        chunks: chunks.length,
        backend,
        model: backend === 'ollama' ? model : ggufPath
      };
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') throw new CoreError('ABORTED', 'Post-processing cancelled');
      this.lastError = String(error?.message ?? error).slice(0, 200);
      return {
        text: input,
        rawText: input,
        attempted: true,
        applied: false,
        changed: false,
        succeeded: false,
        fallbackReason: this.lastError,
        latencyMs: Math.round(performance.now() - started),
        backend,
        model: backend === 'ollama' ? model : ggufPath
      };
    }
  }

  async unloadOllama(model) {
    if (!model) return;
    try {
      await this.fetch(`${this.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
        signal: AbortSignal.timeout(3000)
      });
    } catch { /* best effort */ }
  }

  async unloadLlama(expectedGen = null) {
    if (expectedGen !== null && expectedGen !== this.llamaGen) return;
    this.llamaGen++;
    this._clearLlamaIdle();
    const child = this.llamaProc;
    const llamaCleanup = this._llamaCleanup;
    this._llamaCleanup = null;
    this.llamaProc = null;
    this.llamaPort = null;
    this.llamaModelPath = null;
    this.llamaState = 'cold';
    if (!child) {
      llamaCleanup?.();
      return;
    }
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          llamaCleanup?.();
          resolve();
        }
      };
      child.once('close', finish);
      child.once('exit', finish);
      const timer = setTimeout(() => { killProcessGroup(child, 'SIGKILL'); finish(); }, this.killGraceMs);
      if (!killProcessGroup(child, 'SIGTERM')) finish();
    });
  }

  async unload(backend, model) {
    if (backend === 'ollama' && model) await this.unloadOllama(model);
    await this.unloadLlama();
  }

  async dispose() {
    this.disposed = true;
    await this.unloadLlama();
  }
}

function parseKeepAliveMs(value, fallbackMs) {
  if (value === '0' || value === 0) return 0;
  const match = /^(\d+)\s*([smh])$/i.exec(String(value ?? '').trim());
  if (!match) return fallbackMs;
  const n = Number(match[1]);
  const mult = match[2].toLowerCase() === 'h' ? 3600000 : match[2].toLowerCase() === 'm' ? 60000 : 1000;
  return n * mult;
}
