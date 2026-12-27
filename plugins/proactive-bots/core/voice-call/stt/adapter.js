const MODEL = 'gigaam-v4';
const PROVIDER = 'dots-local-gigaam';
const IDLE_MS = 90_000;
const LIMIT_MS = 20_000;
const MAX_PENDING = 6;
const MAX_AUDIO_BYTES = 44 + 120 * 32_000;

function decode(audio) {
  // Dots produces canonical 16 kHz mono WAV. Reject formats requiring codecs,
  // optional chunks and inconsistent lengths before waking the worker.
  const invalid = () => new Error('Expected 16 kHz mono PCM16 WAV up to 120 seconds');
  let wav;
  if (audio instanceof Uint8Array && audio.byteLength <= MAX_AUDIO_BYTES) {
    wav = Buffer.from(audio); // queued data must not alias caller memory
  } else {
    const rawData = typeof audio === 'string' ? audio : audio?.format === 'wav' ? audio.data : null;
    if (typeof rawData !== 'string') throw invalid();
    const data = rawData.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!data || data.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) throw invalid();
    wav = Buffer.from(data, 'base64');
    if (wav.toString('base64') !== data) throw invalid();
  }
  if (wav.length <= 44 || wav.length > MAX_AUDIO_BYTES || wav.length % 2 ||
      wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('latin1', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== 16000 || wav.readUInt32LE(28) !== 32000 ||
      wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('latin1', 36, 40) !== 'data' ||
      wav.readUInt32LE(40) !== wav.length - 44) throw invalid();

  let squares = 0, peak = 0;
  for (let offset = 44; offset < wav.length; offset += 2) {
    const value = wav.readInt16LE(offset);
    squares += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  const samples = (wav.length - 44) / 2;
  const db = value => 20 * Math.log10(Math.max(1e-6, value / 32768));
  return {
    // The final uint32 of this WAV is already the little-endian PCM byte count.
    frame: samples < 1600 || peak < 16 ? null : wav.subarray(40),
    durationMs: Math.round(samples / 16),
    rmsDb: db(Math.sqrt(squares / samples)), peakDb: db(peak),
  };
}

// A single child, a bounded queue and one in-flight frame. Never send project
// IDs, chat context, model selectors or file names down the pipe.
export function createAdapter(launch) {
  const queue = [];
  let child = null, active = null, ready = false, disposed = false, launching = false;
  let idle, deadline;

  function stop(error = new Error('Local GigaAM-v4 unavailable')) {
    clearTimeout(idle);
    clearTimeout(deadline);
    launching = false;
    const worker = child;
    child = null;
    ready = false;
    active?.reject(error);
    active = null;
    for (const job of queue.splice(0)) job.reject(error);
    if (worker) {
      worker.stdin.destroy();
      worker.stdout.destroy();
      worker.kill('SIGKILL');
    }
  }

  function attachWorker(worker) {
    if (!worker || disposed) {
      try { worker?.kill?.('SIGKILL'); } catch {}
      return;
    }
    child = worker;
    let pending = '';
    const fail = () => { if (child === worker) stop(); };
    worker.on('error', fail);
    worker.once('exit', fail);
    worker.stdin.on('error', fail);
    worker.stdout.on('error', fail);
    worker.stdout.once('end', fail);
    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', chunk => {
      if (worker !== child) return;
      pending += chunk;
      if (pending.length > 65_536) return fail();
      if (!pending.includes('\n')) return;
      if (pending.indexOf('\n') !== pending.length - 1) return fail();
      let reply;
      try { reply = JSON.parse(pending); } catch { return fail(); }
      pending = '';
      clearTimeout(deadline);
      if (!ready && reply?.ready === true) {
        ready = true;
      } else if (active && typeof reply?.text === 'string') {
        active.resolve(reply.text.trim());
        active = null;
      } else return fail();
      pump();
    });
  }

  function start() {
    if (launching || child) return;
    launching = true;
    deadline = setTimeout(() => stop(new Error('Local STT startup timed out')), LIMIT_MS);
    const launched = launch();
    if (launched && typeof launched.then === 'function') {
      launched.then((worker) => {
        if (!launching) {
          try { worker?.kill?.('SIGKILL'); } catch {}
          return;
        }
        launching = false;
        if (disposed || !queue.length) {
          try { worker?.kill?.('SIGKILL'); } catch {}
          if (!disposed && !queue.length) stop();
          return;
        }
        attachWorker(worker);
      }, (err) => {
        if (!launching) return;
        stop(err instanceof Error ? err : new Error('Local GigaAM-v4 unavailable'));
      });
    } else {
      launching = false;
      attachWorker(launched);
    }
  }

  function pump() {
    clearTimeout(idle);
    if (active) return;
    if (!queue.length) {
      if (!ready) return stop();
      // Idle workers must not prevent DSH from shutting down. EOF on the
      // private pipe also releases the model if the parent exits abruptly.
      child.unref();
      child.stdin.unref();
      child.stdout.unref();
      idle = setTimeout(() => stop(), IDLE_MS);
      idle.unref();
      return;
    }
    if (!child) {
      if (!launching) {
        try { start(); } catch { stop(); }
      }
      return;
    }
    if (!ready) return;
    child.ref();
    child.stdin.ref();
    child.stdout.ref();
    active = queue.shift();
    if (!active.frame) {
      active.resolve();
      active = null;
      return pump();
    }
    deadline = setTimeout(() => stop(new Error('Local STT timed out')), LIMIT_MS);
    try { child.stdin.write(active.frame); } catch { stop(); }
  }

  async function submit(frame, partialKey, signal) {
    signal?.throwIfAborted();
    if (disposed) throw new Error('Local STT disposed');
    const abortError = () => new DOMException('Speech request cancelled', 'AbortError');
    const prior = partialKey && queue.find(job => job.partialKey === partialKey);
    if (prior) {
      queue.splice(queue.indexOf(prior), 1);
      prior.reject(abortError());
    }
    if (queue.length >= MAX_PENDING) throw new Error('Local STT busy');
    const job = { frame, partialKey, ...Promise.withResolvers() };
    const expire = setTimeout(() => {
      const index = queue.indexOf(job);
      if (index >= 0) {
        queue.splice(index, 1);
        job.reject(new Error('Local STT queue timed out'));
        pump();
      }
    }, LIMIT_MS);
    const cancel = () => {
      job.reject(abortError());
      if (active === job) {
        // Drain a cancelled partial's reply before the next request. Killing
        // the model at each utterance boundary would force a cold start.
        if (!partialKey && !queue.length) stop();
      } else {
        const index = queue.indexOf(job);
        if (index >= 0) queue.splice(index, 1);
        pump();
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    queue.push(job);
    pump();
    try { return await job.promise; }
    finally {
      clearTimeout(expire);
      signal?.removeEventListener('abort', cancel);
    }
  }

  function status() {
    return {
      provider: PROVIDER,
      settings: { sttModelId: MODEL, language: 'auto' },
      engine: { modelId: MODEL, device: 'mps', ready },
    };
  }

  return {
    provider: PROVIDER, status, composerStatus: status,
    async prepareModel(_modelId, signal) {
      await submit(null, null, signal);
      return { modelId: MODEL, ready: true };
    },
    async transcribeCallChunk(request, signal) {
      signal?.throwIfAborted();
      if (disposed) throw new Error('Local STT disposed');
      const started = performance.now();
      const { frame, ...meta } = decode(request?.audio ?? request?.audioBase64);
      const isPartial = Boolean(request.isPartial);
      const key = isPartial ? String(request.coalesceKey || 'partial').slice(0, 160) : null;
      const text = frame ? await submit(frame, key, signal) : '';
      return {
        ...meta, text, isPartial, modelId: MODEL, filtered: !text,
        latencyMs: Math.round(performance.now() - started),
      };
    },
    dispose() {
      disposed = true;
      stop(new Error('Local STT disposed'));
    },
  };
}
