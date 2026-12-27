import { spawn as nodeSpawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { CoreError, checkAbort, fail } from '../errors.js';
import { killProcessGroup, registerChildGuard } from '../process-guard.js';
import { WhisperEngine, parseWhisperVerboseOutput } from '../whisper-engine.js';

export function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new CoreError('ABORTED', 'Operation cancelled')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new CoreError('ABORTED', 'Operation cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Warm whisper-server adapter on 127.0.0.1 with automatic fallback to whisper-cli.
 * Never passes `-nt` so audio > 30s keeps accurate window timestamps and never drops words.
 */
export class WhisperServerAdapter {
  constructor({
    spawn = nodeSpawn,
    fs = nodeFs,
    fetchImpl = globalThis.fetch,
    timeoutMs = 120000,
    startupTimeoutMs = 30000,
    killGraceMs = 1500,
    maxOutputBytes = 1048576,
    maxTextChars = 100000,
    carryInitialPrompt = true,
    suppressNst = true,
    noSpeechThold = 0.6,
    entropyThold = 2.4,
    logprobThold = -1.0,
    spawnWatchdog = null
  } = {}) {
    this.id = 'whisper-server';
    this.displayName = 'whisper.cpp Server';
    this.capabilities = Object.freeze({ prompt: true, boost: false, warmServer: true, cleanMode: false, punctuation: true });
    this.spawn = spawn;
    this.spawnWatchdog = spawnWatchdog;
    this.fs = fs;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.killGraceMs = killGraceMs;
    this.maxOutputBytes = maxOutputBytes;
    this.maxTextChars = maxTextChars;
    this.carryInitialPrompt = carryInitialPrompt;
    this.suppressNst = suppressNst;
    this.noSpeechThold = noSpeechThold;
    this.entropyThold = entropyThold;
    this.logprobThold = logprobThold;

    this.proc = null;
    this.port = null;
    this.loadedModelId = null;
    this.loadedModelPath = null;
    this.state = 'cold';
    this.lastError = null;
    this.startedAt = 0;
    this.preparing = null;
    this.fallbackCli = null;
    this._childCleanup = null;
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

  async health(model) {
    const modelPath = model?.resolved?.modelPath ?? model?.artifact?.paths?.[0];
    const serverPath = model?.resolved?.serverPath ?? model?.artifact?.serverPath;
    const cliPath = model?.resolved?.cliPath ?? model?.artifact?.cliPath;
    const check = async (path, exec) => {
      if (!path) return { exists: false, valid: false, reason: 'missing' };
      try {
        const stat = await this.fs.stat(path);
        return { exists: true, valid: stat.isFile() && stat.size > 0 && (!exec || (stat.mode & 0o111) !== 0), size: stat.size };
      } catch (error) {
        return { exists: false, valid: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
      }
    };
    const [mStat, sStat, cStat] = await Promise.all([check(modelPath, false), check(serverPath, true), check(cliPath, true)]);
    return {
      ready: Boolean(mStat.valid && (sStat.valid || cStat.valid)),
      warmAvailable: Boolean(mStat.valid && sStat.valid),
      model: mStat,
      server: sStat,
      cli: cStat,
      mode: sStat.valid ? 'warm-server' : 'cli-per-request'
    };
  }

  async prepare(model, signal) {
    checkAbort(signal);
    const modelPath = model?.resolved?.modelPath;
    const serverPath = model?.resolved?.serverPath;
    if (!modelPath) fail('MODEL_MISSING', 'Whisper GGML model file is missing');
    if (!serverPath) {
      // No whisper-server binary: stay cold and let transcribe use CLI fallback.
      this.state = 'cold';
      this.loadedModelId = model.id;
      this.loadedModelPath = modelPath;
      return;
    }
    if (this.proc && this.state === 'warm' && this.loadedModelPath === modelPath) return;
    if (this.preparing) {
      await this.preparing;
      if (this.proc && this.state === 'warm' && this.loadedModelPath === modelPath) return;
    }

    const op = (async () => {
      await this.unload();
      checkAbort(signal);
      this.state = 'starting';
      this.lastError = null;
      const port = await allocateLoopbackPort();
      const argv = [
        '-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '--flash-attn',
        '--no-speech-thold', String(this.noSpeechThold),
        '--entropy-thold', String(this.entropyThold),
        '--logprob-thold', String(this.logprobThold)
      ];
      if (this.suppressNst) argv.push('--suppress-nst');

      let child;
      try {
        child = this.spawn(serverPath, argv, {
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch {
        this.state = 'error';
        this.lastError = 'Could not start whisper-server';
        fail('SPAWN_FAILED', 'Could not start whisper-server');
      }
      this.proc = child;
      this.port = port;
      this.loadedModelId = model.id;
      this.loadedModelPath = modelPath;
      this._childCleanup = registerChildGuard(child, {
        isRealProcess: this.spawn === nodeSpawn,
        spawnWatchdog: this.spawnWatchdog
      });

      let exited = false;
      let exitCode = null;
      child.stdout?.resume();
      child.stderr?.resume();
      child.once('error', () => {
        if (this.proc === child) {
          this.state = 'error';
          this.lastError = 'whisper-server process error';
        }
      });
      child.once('close', code => {
        exited = true;
        exitCode = code;
        if (this.proc === child) {
          this.proc = null;
          this.port = null;
          if (this.state === 'warm') this.state = 'cold';
        }
      });

      const deadline = performance.now() + this.startupTimeoutMs;
      while (performance.now() < deadline) {
        if (signal?.aborted) { await this.unload(); throw new CoreError('ABORTED', 'Server startup cancelled'); }
        if (exited) {
          this.state = 'error';
          this.lastError = `whisper-server exited (${exitCode})`;
          fail('MODEL_FAILED', `whisper-server exited before becoming ready (${exitCode})`);
        }
        try {
          const res = await this.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
          if (res.ok) {
            this.state = 'warm';
            this.startedAt = Date.now();
            return;
          }
        } catch { /* keep polling until ready */ }
        await waitMs(120, signal);
      }

      await this.unload();
      this.state = 'error';
      this.lastError = 'whisper-server startup timed out';
      fail('TIMEOUT', 'whisper-server startup timed out');
    })();

    this.preparing = op;
    try { await op; } finally { if (this.preparing === op) this.preparing = null; }
  }

  async transcribe(job, model, signal) {
    checkAbort(signal);
    const promptText = job.prompt || (job.hints?.length ? job.hints.join(', ') : '');
    const carry = job.options?.carryInitialPrompt ?? this.carryInitialPrompt;

    // Try warm whisper-server first if available
    if (model?.resolved?.serverPath) {
      try {
        const wasWarm = Boolean(this.proc && this.state === 'warm' && this.loadedModelPath === model?.resolved?.modelPath);
        const loadStarted = performance.now();
        await this.prepare(model, signal);
        const loadSeconds = wasWarm ? 0 : Math.round(performance.now() - loadStarted) / 1000;
        if (this.proc && this.state === 'warm' && this.port) {
          const inferStarted = performance.now();
          const form = new FormData();
          form.append('file', new Blob([job.bytes], { type: 'audio/wav' }), 'input.wav');
          form.append('language', job.language);
          form.append('response_format', 'verbose_json');
          form.append('temperature', '0.0');
          form.append('temperature_inc', '0.2');
          form.append('no_speech_thold', String(this.noSpeechThold));
          form.append('entropy_thold', String(this.entropyThold));
          form.append('logprob_thold', String(this.logprobThold));
          if (promptText) {
            form.append('prompt', promptText);
            if (carry) form.append('carry_initial_prompt', 'true');
          }
          const reqSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
            : AbortSignal.timeout(this.timeoutMs);
          const response = await this.fetch(`http://127.0.0.1:${this.port}/inference`, {
            method: 'POST',
            body: form,
            signal: reqSignal
          });
          if (!response.ok) fail('MODEL_FAILED', `whisper-server returned HTTP ${response.status}`);
          const raw = await response.text();
          if (Buffer.byteLength(raw, 'utf8') > this.maxOutputBytes) fail('OUTPUT_LIMIT', 'whisper-server output exceeds limit');
          const parsed = parseWhisperVerboseOutput(raw, this.maxTextChars);
          return {
            text: parsed.text,
            audioSeconds: job.audioSeconds,
            rmsDb: job.rmsDb,
            peakDb: job.peakDb,
            avgNoSpeechProb: parsed.avgNoSpeechProb,
            avgLogprob: parsed.avgLogprob,
            filteredSegments: parsed.filteredSegments,
            loadSeconds,
            coldLoad: loadSeconds > 0.05,
            inferenceSeconds: (performance.now() - inferStarted) / 1000,
            adapterId: this.id,
            modelId: model.id,
            warm: true
          };
        }
      } catch (error) {
        if (signal?.aborted || error?.code === 'ABORTED') throw new CoreError('ABORTED', 'Transcription cancelled');
        this.lastError = String(error?.message ?? error).slice(0, 200);
        // Fall through to CLI fallback if cliPath exists
        if (!model?.resolved?.cliPath) throw error;
      }
    }

    // Fallback to cold whisper-cli (also without -nt!)
    if (!model?.resolved?.cliPath || !model?.resolved?.modelPath) {
      fail('MODEL_MISSING', 'Whisper CLI or model file is unavailable');
    }
    const cli = new WhisperEngine({
      cliPath: model.resolved.cliPath,
      modelPath: model.resolved.modelPath,
      spawn: this.spawn,
      fs: this.fs,
      timeoutMs: this.timeoutMs,
      killGraceMs: this.killGraceMs,
      maxOutputBytes: this.maxOutputBytes,
      maxTextChars: this.maxTextChars,
      noSpeechThold: this.noSpeechThold,
      entropyThold: this.entropyThold,
      logprobThold: this.logprobThold,
      suppressNst: this.suppressNst
    });
    this.fallbackCli = cli;
    try {
      const result = await cli.transcribe({
        audio: job.bytes,
        language: job.language,
        hints: job.hints,
        prompt: job.prompt,
        carryInitialPrompt: carry
      }, signal);
      return { ...result, loadSeconds: 0, coldLoad: true, adapterId: 'whisper-cli-fallback', modelId: model.id, warm: false };
    } finally {
      this.fallbackCli = null;
      await cli.dispose();
    }
  }

  async unload() {
    const child = this.proc;
    const childCleanup = this._childCleanup;
    this._childCleanup = null;
    this.proc = null;
    this.port = null;
    this.loadedModelId = null;
    this.loadedModelPath = null;
    this.startedAt = 0;
    this.state = 'cold';
    if (this.fallbackCli) await this.fallbackCli.dispose().catch(() => {});
    if (!child) {
      childCleanup?.();
      return;
    }
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(killTimer);
          childCleanup?.();
          resolve();
        }
      };
      child.once('close', finish);
      child.once('exit', finish);
      const killTimer = setTimeout(() => { killProcessGroup(child, 'SIGKILL'); finish(); }, this.killGraceMs);
      if (!killProcessGroup(child, 'SIGTERM')) finish();
    });
  }
}
