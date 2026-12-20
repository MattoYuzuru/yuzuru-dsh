import { spawn as nodeSpawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { CoreError, checkAbort, fail } from './errors.js';
import { validateWav } from './audio.js';

function integer(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) fail('INVALID_CONFIG', `Invalid ${name}`);
  return result;
}

export function parseWhisperOutput(json, maxTextChars = 100000) {
  let value;
  try { value = JSON.parse(json); } catch { fail('INVALID_MODEL_OUTPUT', 'Whisper returned invalid JSON'); }
  const text = typeof value?.text === 'string' ? value.text
    : Array.isArray(value?.transcription) && value.transcription.every(item => typeof item?.text === 'string')
      ? value.transcription.map(item => item.text).join('') : undefined;
  if (typeof text !== 'string' || text.length > maxTextChars || /\u0000/.test(text)) {
    fail('INVALID_MODEL_OUTPUT', 'Whisper JSON contains invalid or excessive transcript text');
  }
  return text.trim();
}

/**
 * Parses whisper-server `verbose_json` (authoritative `segments[]` with per-segment
 * `no_speech_prob` and `avg_logprob` filtering) or falls back to standard JSON output.
 */
export function parseWhisperVerboseOutput(json, maxTextChars = 100000) {
  let value;
  try { value = JSON.parse(json); } catch { fail('INVALID_MODEL_OUTPUT', 'Whisper returned invalid JSON'); }
  if (Array.isArray(value?.segments)) {
    const kept = [];
    let filteredSegments = 0;
    let noSpeechSum = 0, noSpeechCount = 0;
    let logprobSum = 0, logprobCount = 0;
    for (const seg of value.segments) {
      if (!seg || typeof seg.text !== 'string') fail('INVALID_MODEL_OUTPUT', 'Whisper verbose_json contains invalid segment');
      if (/\u0000/.test(seg.text)) fail('INVALID_MODEL_OUTPUT', 'Whisper JSON contains invalid or excessive transcript text');
      const nsp = Number.isFinite(seg.no_speech_prob) ? seg.no_speech_prob : null;
      const lp = Number.isFinite(seg.avg_logprob) ? seg.avg_logprob : null;
      if (nsp !== null) { noSpeechSum += nsp; noSpeechCount++; }
      if (lp !== null) { logprobSum += lp; logprobCount++; }
      if ((nsp !== null && nsp >= 0.85) || (nsp !== null && nsp >= 0.65 && lp !== null && lp <= -0.8)) {
        filteredSegments++;
        continue;
      }
      kept.push(seg.text);
    }
    const text = kept.join('').trim();
    if (text.length > maxTextChars) fail('INVALID_MODEL_OUTPUT', 'Whisper JSON contains invalid or excessive transcript text');
    return {
      text,
      filteredSegments,
      avgNoSpeechProb: noSpeechCount ? Math.round((noSpeechSum / noSpeechCount) * 1000) / 1000 : null,
      avgLogprob: logprobCount ? Math.round((logprobSum / logprobCount) * 1000) / 1000 : null
    };
  }
  return {
    text: parseWhisperOutput(json, maxTextChars),
    filteredSegments: 0,
    avgNoSpeechProb: null,
    avgLogprob: null
  };
}

/** One cold whisper-cli process per request. No imports/health calls load the model. */
export class WhisperEngine {
  constructor({ cliPath, modelPath, spawn = nodeSpawn, fs = nodeFs, tmpDir = tmpdir(),
    timeoutMs, killGraceMs, maxQueue, maxAudioSeconds = 120, maxOutputBytes, maxTextChars,
    noSpeechThold, entropyThold, logprobThold, suppressNst = false } = {}) {
    for (const [key, path] of Object.entries({ cliPath, modelPath, tmpDir })) {
      if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) fail('INVALID_CONFIG', `${key} must be an absolute path`);
    }
    if (typeof spawn !== 'function') fail('INVALID_CONFIG', 'spawn must be a function');
    this.cliPath = cliPath;
    this.modelPath = modelPath;
    this.spawn = spawn;
    this.fs = fs;
    this.tmpDir = tmpDir;
    this.timeoutMs = integer(timeoutMs, 120000, 1, 600000, 'timeoutMs');
    this.killGraceMs = integer(killGraceMs, 1000, 1, 10000, 'killGraceMs');
    this.maxQueue = integer(maxQueue, 2, 0, 10, 'maxQueue');
    this.maxOutputBytes = integer(maxOutputBytes, 1048576, 1024, 4194304, 'maxOutputBytes');
    this.maxTextChars = integer(maxTextChars, 100000, 1, 1000000, 'maxTextChars');
    if (!Number.isFinite(maxAudioSeconds) || maxAudioSeconds <= 0 || maxAudioSeconds > 600) fail('INVALID_CONFIG', 'Invalid maxAudioSeconds');
    this.maxAudioSeconds = maxAudioSeconds;
    this.noSpeechThold = Number.isFinite(noSpeechThold) ? noSpeechThold : undefined;
    this.entropyThold = Number.isFinite(entropyThold) ? entropyThold : undefined;
    this.logprobThold = Number.isFinite(logprobThold) ? logprobThold : undefined;
    this.suppressNst = Boolean(suppressNst);
    this.queue = [];
    this.active = null;
    this.disposed = false;
  }

  async health() {
    const inspect = async (path, executable) => {
      try {
        const stat = await this.fs.stat(path);
        return { exists: true, valid: stat.isFile() && stat.size > 0 && (!executable || (stat.mode & 0o111) !== 0), size: stat.size };
      } catch (error) { return { exists: false, valid: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
    };
    const [cli, model] = await Promise.all([inspect(this.cliPath, true), inspect(this.modelPath, false)]);
    return { ready: !this.disposed && cli.valid && model.valid, cli, model, disposed: this.disposed,
      mode: 'cli-per-request', coldStart: true, note: 'Each request starts whisper-cli and reloads the model; stat-only health does not measure cold latency.' };
  }

  transcribe({ audio, language = 'ru', hints = [], prompt = '', carryInitialPrompt = true } = {}, signal) {
    try {
      checkAbort(signal);
      if (this.disposed) fail('DISPOSED', 'Whisper engine is disposed');
      if (this.active && this.queue.length >= this.maxQueue) fail('BUSY', 'Whisper request queue is full');
      if (typeof language !== 'string' || !/^(?:auto|[a-z]{2,3}(?:-[a-z]{2})?)$/.test(language)) fail('INVALID_LANGUAGE', 'Invalid language');
      if (!Array.isArray(hints) || hints.length > 64 || hints.some(term => typeof term !== 'string' || !term.trim() || term.length > 120 || /[\r\n\x00-\x1f\x7f]/.test(term))
        || hints.join(', ').length > 2048) fail('INVALID_HINTS', 'Whisper hints exceed bounded plain-text limits');
      if (typeof prompt !== 'string' || prompt.length > 2048 || /[\x00-\x1f\x7f]/.test(prompt)) fail('INVALID_HINTS', 'Whisper prompt must be bounded single-line text');
      const validated = validateWav(audio, { maxAudioSeconds: this.maxAudioSeconds });
      return new Promise((resolve, reject) => {
        const job = { ...validated, language, hints: [...hints], prompt: prompt.trim(), carryInitialPrompt: carryInitialPrompt !== false, resolve, reject, signal };
        job.onAbort = () => {
          const index = this.queue.indexOf(job);
          if (index !== -1) {
            this.queue.splice(index, 1);
            signal.removeEventListener('abort', job.onAbort);
            reject(new CoreError('ABORTED', 'Queued transcription cancelled'));
          }
        };
        signal?.addEventListener('abort', job.onAbort, { once: true });
        this.queue.push(job);
        this.pump();
      });
    } catch (error) { return Promise.reject(error); }
  }

  pump() {
    if (this.active || !this.queue.length || this.disposed) return;
    const job = this.queue.shift();
    job.signal?.removeEventListener('abort', job.onAbort);
    const controller = new AbortController();
    const abort = () => controller.abort();
    job.signal?.addEventListener('abort', abort, { once: true });
    if (job.signal?.aborted) controller.abort();
    this.active = { controller, done: null };
    this.active.done = this.run(job, controller.signal).then(job.resolve, job.reject).finally(() => {
      job.signal?.removeEventListener('abort', abort);
      this.active = null;
      this.pump();
    });
  }

  async run(job, signal) {
    checkAbort(signal);
    let directory;
    const started = performance.now();
    try {
      directory = await this.fs.mkdtemp(join(this.tmpDir, 'dsh-whisper-'));
      await this.fs.chmod(directory, 0o700);
      const wavPath = join(directory, 'input.wav');
      const outputPrefix = join(directory, 'result');
      await this.fs.writeFile(wavPath, job.bytes, { mode: 0o600, flag: 'wx' });
      checkAbort(signal);
      // Never pass `-nt` (`--no-timestamps`): whisper.cpp drops words across 30s boundaries when `-nt` is set.
      const argv = ['-m', this.modelPath, '-f', wavPath, '-l', job.language, '-oj', '-of', outputPrefix];
      if (this.suppressNst) argv.push('--suppress-nst');
      if (this.noSpeechThold !== undefined) argv.push('--no-speech-thold', String(this.noSpeechThold));
      if (this.entropyThold !== undefined) argv.push('--entropy-thold', String(this.entropyThold));
      if (this.logprobThold !== undefined) argv.push('--logprob-thold', String(this.logprobThold));
      const promptText = job.prompt || (job.hints.length ? job.hints.join(', ') : '');
      if (promptText) {
        argv.push('--prompt', promptText);
        if (job.carryInitialPrompt !== false) argv.push('--carry-initial-prompt');
      }
      await this.runProcess(argv, signal);
      checkAbort(signal);
      const outputPath = `${outputPrefix}.json`;
      const stat = await this.fs.stat(outputPath);
      if (!stat.isFile() || stat.size > this.maxOutputBytes) fail('OUTPUT_LIMIT', 'Whisper JSON output exceeds limit');
      // Bounded read even if a buggy CLI writes past the stat size between calls.
      const handle = await this.fs.open(outputPath, 'r');
      let bytes;
      try {
        const buffer = Buffer.alloc(this.maxOutputBytes + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const read = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!read.bytesRead) break;
          offset += read.bytesRead;
        }
        if (offset > this.maxOutputBytes) fail('OUTPUT_LIMIT', 'Whisper JSON output exceeds limit');
        bytes = buffer.subarray(0, offset);
      } finally { await handle.close(); }
      checkAbort(signal);
      const text = parseWhisperOutput(bytes.toString('utf8'), this.maxTextChars);
      return { text, audioSeconds: job.audioSeconds, rmsDb: job.rmsDb, peakDb: job.peakDb, inferenceSeconds: (performance.now() - started) / 1000 };
    } finally {
      // This is always our own mkdtemp result, never a caller-computed path.
      if (directory) await this.fs.rm(directory, { recursive: true, force: true });
    }
  }

  runProcess(argv, signal) {
    return new Promise((resolve, reject) => {
      let child;
      let terminalError;
      let observedBytes = 0;
      let killTimer;
      let timeout;
      let closed = false;
      const stop = (error) => {
        if (terminalError || closed) return;
        terminalError = error;
        try { child.kill('SIGTERM'); } catch { /* close/error remains authoritative */ }
        if (!closed) killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* wait for close */ } }, this.killGraceMs);
      };
      const onAbort = () => stop(new CoreError('ABORTED', 'Transcription cancelled'));
      const onData = (chunk) => {
        observedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        // Neither stdout nor stderr (which may echo audio context) is retained/logged.
        if (observedBytes > this.maxOutputBytes) stop(new CoreError('OUTPUT_LIMIT', 'Whisper process output exceeds limit'));
      };
      try { child = this.spawn(this.cliPath, argv, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
      catch { reject(new CoreError('SPAWN_FAILED', 'Could not start whisper-cli')); return; }
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', () => { terminalError ??= new CoreError('SPAWN_FAILED', 'Could not start whisper-cli'); });
      child.once('close', (code) => {
        closed = true;
        clearTimeout(timeout);
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        if (terminalError) reject(terminalError);
        else if (code !== 0) reject(new CoreError('MODEL_FAILED', 'Whisper process failed'));
        else resolve();
      });
      timeout = setTimeout(() => stop(new CoreError('TIMEOUT', 'Whisper transcription timed out')), this.timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  async dispose() {
    this.disposed = true;
    for (const job of this.queue.splice(0)) {
      job.signal?.removeEventListener('abort', job.onAbort);
      job.reject(new CoreError('DISPOSED', 'Whisper engine is disposed'));
    }
    const active = this.active;
    active?.controller.abort();
    await active?.done;
  }
}
