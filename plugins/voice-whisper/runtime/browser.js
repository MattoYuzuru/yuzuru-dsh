// Browser-only helpers. Importing this module never acquires media or opens audio.
export function encodeWave(samples, sampleRate = 16000) {
  if (!(samples instanceof Float32Array) || sampleRate !== 16000) throw new Error('Expected mono 16 kHz samples');
  const bytes = new Uint8Array(44 + samples.length * 2); const view = new DataView(bytes.buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); };
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const value = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0; view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true); }
  return bytes;
}
export function resampleMono(channels, sourceRate, targetRate = 16000) {
  if (!Array.isArray(channels) || !channels.length || !channels.every(c => c instanceof Float32Array && c.length === channels[0].length)) throw new Error('Invalid audio channels');
  if (!Number.isFinite(sourceRate) || sourceRate < 8000 || sourceRate > 384000 || targetRate !== 16000) throw new Error('Invalid audio rate');
  const sourceLength = channels[0].length; const length = Math.floor(sourceLength * targetRate / sourceRate);
  const output = new Float32Array(length); const ratio = sourceRate / targetRate;
  for (let i = 0; i < length; i++) {
    const start = i * ratio, end = Math.min(sourceLength, (i + 1) * ratio); let sum = 0, weight = 0;
    for (let index = Math.floor(start); index < Math.ceil(end); index++) { const overlap = Math.max(0, Math.min(end, index + 1) - Math.max(start, index)); for (const channel of channels) sum += (Number.isFinite(channel[index]) ? channel[index] : 0) * overlap; weight += overlap * channels.length; }
    output[i] = weight ? sum / weight : 0;
  }
  return output;
}
export function toBase64(bytes, env = globalThis) {
  if (env === globalThis && typeof bytes?.toBase64 === 'function') return bytes.toBase64();
  if (typeof env?.Buffer === 'function') return env.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = ''; for (let offset = 0; offset < bytes.length; offset += 16384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return env.btoa(binary);
}
export function classifyCaptureError(error) {
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? error ?? '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /permission denied|not allowed|denied permission/i.test(message)) {
    return 'micPermissionDenied';
  }
  return null;
}
// Maps a microphone RMS to 0..1 on a perceptual dB scale: room noise stays a dot, normal speech fills most of the height.
export function levelFromRms(rms) {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  const value = (20 * Math.log10(rms) + 56) / 44;
  return value < 0.06 ? 0 : Math.min(1, value);
}
/**
 * Splits one continuous mono stream into bounded segments for incremental recognition.
 * A segment ends at the first natural pause after `minSeconds`, or at the quietest recent
 * frame when `maxSeconds` is reached, so words are rarely cut. Segments without enough
 * speech are flagged so the caller can skip them (Whisper invents text for pure silence).
 */
export class SpeechSegmenter {
  constructor({ sampleRate, minSeconds = 16, maxSeconds = 28, pauseSeconds = 0.35, minSpeechSeconds = 0.18, frameSeconds = 0.02, hangoverFrames = 6, padFrames = 8 } = {}) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) throw new Error('Invalid audio rate');
    if (!(maxSeconds > 0) || !(minSeconds > 0) || minSeconds > maxSeconds) throw new Error('Invalid segment bounds');
    this.rate = sampleRate; this.frame = Math.max(1, Math.round(sampleRate * frameSeconds));
    this.min = Math.round(minSeconds * sampleRate); this.max = Math.max(this.frame * 2, Math.round(maxSeconds * sampleRate));
    this.pauseFrames = Math.max(1, Math.round(pauseSeconds / frameSeconds)); this.minSpeechFrames = Math.max(1, Math.round(minSpeechSeconds / frameSeconds));
    this.hangoverFrames = Math.max(0, Math.round(hangoverFrames)); this.hangover = 0;
    this.padFrames = Math.max(0, Math.round(padFrames));
    this.buffer = new Float32Array(this.max + this.frame); this.length = 0; this.flags = []; this.rawFlags = []; this.levels = []; this.silentRun = 0;
    this.floor = -58; this.calibrated = false; this.calibFrames = 0; this.recentDb = [];
  }
  push(samples) {
    const out = []; let offset = 0;
    while (offset < samples.length) {
      const room = this.frame - (this.length % this.frame); const take = Math.min(room, samples.length - offset);
      this.buffer.set(samples.subarray(offset, offset + take), this.length); this.length += take; offset += take;
      if (this.length % this.frame === 0) { const segment = this.frameDone(); if (segment) out.push(segment); }
    }
    return out;
  }
  frameDone() {
    let sum = 0; for (let i = this.length - this.frame; i < this.length; i++) { const value = this.buffer[i]; sum += Number.isFinite(value) ? value * value : 0; }
    const db = 20 * Math.log10(Math.sqrt(sum / this.frame) + 1e-9);
    let rawSilent;
    if (db < -90) {
      // Digital silence / macOS AudioWorklet warmup zeros: never consume calibration frames or collapse noise floor.
      this.recentDb.length = 0;
      rawSilent = true;
    } else {
      const clampedDb = Math.max(-72, db);
      if (!this.calibrated) {
        if (this.calibFrames === 0) {
          if (clampedDb <= -28) { this.floor = clampedDb; this.calibFrames = 1; }
          else { this.floor = -52; this.calibrated = true; }
        } else if (clampedDb <= -28) {
          this.floor = Math.min(-26, this.floor * 0.7 + clampedDb * 0.3);
          if (++this.calibFrames >= 10) this.calibrated = true;
        } else {
          this.calibrated = true;
        }
      }
      if (this.calibrated) {
        if (clampedDb <= -28) {
          this.recentDb.push(clampedDb);
          if (this.recentDb.length > 12) this.recentDb.shift();
          if (this.recentDb.length === 12) {
            let minR = Infinity, maxR = -Infinity, sumR = 0;
            for (const v of this.recentDb) { if (v < minR) minR = v; if (v > maxR) maxR = v; sumR += v; }
            // Steady low-variance ambient noise (fan/AC) pulls floor up even after immediate speech or warmup zeros.
            if (maxR - minR < 4.0) this.floor = Math.min(-26, this.floor * 0.7 + (sumR / 12) * 0.3);
          }
        } else {
          this.recentDb.length = 0;
        }
        if (clampedDb < this.floor) this.floor = Math.max(-72, this.floor * 0.85 + clampedDb * 0.15);
        else if (clampedDb < this.floor + 6) this.floor = Math.min(-26, this.floor + 0.12);
        else this.floor = Math.min(-26, this.floor + 0.01);
      }
      const threshold = Math.max(this.floor + 9, -44);
      rawSilent = db < threshold;
    }
    let silent = rawSilent;
    if (!rawSilent) this.hangover = this.hangoverFrames;
    else if (this.hangover > 0) { this.hangover--; silent = false; }
    this.flags.push(silent); this.rawFlags.push(rawSilent); this.levels.push(db); this.silentRun = silent ? this.silentRun + 1 : 0;
    if (this.length >= this.min && this.silentRun >= this.pauseFrames) return this.cut(this.flags.length - Math.floor(this.silentRun / 2));
    if (this.length >= this.max) {
      let best = this.levels.length - 1;
      for (let i = Math.floor(this.levels.length * 0.75); i < this.levels.length; i++) if (this.levels[i] < this.levels[best]) best = i;
      return this.cut(Math.max(1, best + 1));
    }
    return null;
  }
  finalize(rawSamples, segFlags, segRawFlags, segLevels) {
    let rawSpeechFrames = 0, firstSpeech = -1, lastSpeech = -1, maxSpeechDb = -120;
    for (let i = 0; i < segFlags.length; i++) {
      if (!segRawFlags[i]) {
        rawSpeechFrames++;
        if (segLevels[i] > maxSpeechDb) maxSpeechDb = segLevels[i];
      }
      if (!segFlags[i]) {
        if (firstSpeech === -1) firstSpeech = i;
        lastSpeech = i;
      }
    }
    const minPeakDb = Math.max(this.floor + 9, -40);
    const speech = rawSpeechFrames >= this.minSpeechFrames && maxSpeechDb >= minPeakDb;
    if (!speech || firstSpeech < 0) return { samples: rawSamples, sampleRate: this.rate, speech: false };
    const startFrame = Math.max(0, firstSpeech - this.padFrames);
    const endFrame = Math.min(segFlags.length, lastSpeech + 1 + this.padFrames);
    const startSample = startFrame * this.frame;
    const endSample = endFrame >= segFlags.length ? rawSamples.length : Math.min(rawSamples.length, endFrame * this.frame);
    const samples = startSample === 0 && endSample === rawSamples.length ? rawSamples : rawSamples.slice(startSample, endSample);
    return { samples, sampleRate: this.rate, speech: true };
  }
  cut(frames) {
    const end = frames * this.frame; const rawSamples = this.buffer.slice(0, end);
    const segFlags = this.flags.slice(0, frames), segRawFlags = this.rawFlags.slice(0, frames), segLevels = this.levels.slice(0, frames);
    this.buffer.copyWithin(0, end, this.length); this.length -= end;
    this.flags = this.flags.slice(frames); this.rawFlags = this.rawFlags.slice(frames); this.levels = this.levels.slice(frames);
    let run = 0; for (let i = this.flags.length - 1; i >= 0 && this.flags[i]; i--) run++; this.silentRun = run;
    return this.finalize(rawSamples, segFlags, segRawFlags, segLevels);
  }
  flush() {
    if (!this.length) return null;
    const rawSamples = this.buffer.slice(0, this.length);
    const segFlags = this.flags, segRawFlags = this.rawFlags, segLevels = this.levels;
    this.length = 0; this.flags = []; this.rawFlags = []; this.levels = []; this.silentRun = 0; this.hangover = 0; this.recentDb = [];
    return this.finalize(rawSamples, segFlags, segRawFlags, segLevels);
  }
}
// Collects mono PCM on the audio thread; message delivery is not subject to background timer throttling.
const PCM_WORKLET = "class LvPcm extends AudioWorkletProcessor{constructor(){super();this.size=2048;this.buffer=new Float32Array(this.size);this.used=0}process(inputs){const input=inputs[0];if(input&&input.length){const channels=input.length,length=input[0].length;for(let i=0;i<length;i++){let sum=0;for(let c=0;c<channels;c++)sum+=input[c][i];this.buffer[this.used++]=sum/channels;if(this.used===this.size){this.port.postMessage(this.buffer,[this.buffer.buffer]);this.buffer=new Float32Array(this.size);this.used=0}}}return true}}registerProcessor('lv-pcm',LvPcm);";
/**
 * Streams microphone PCM into bounded WAV segments while recording continues.
 * Completed segments go to `onSegment`; `stop()` resolves with the final segment (or null when it holds no speech).
 * Recording keeps running while the window is blurred or hidden; only stop/cancel/dispose end it.
 */
export class VoiceCapture {
  constructor({ env = globalThis, maxSeconds = 7200, segmentSeconds = 28, onState = () => {}, onSegment = () => {}, onLimit = () => {} } = {}) {
    this.env = env; this.maxSeconds = maxSeconds; this.segmentSeconds = segmentSeconds; this.onState = onState; this.onSegment = onSegment; this.onLimit = onLimit;
    this.phase = 'idle'; this.generation = 0; this.samples = 0; this.rate = 16000;
  }
  state(value) { this.phase = value; this.onState(value); }
  async start(signal) {
    if (this.phase !== 'idle' || this.stopping) throw new Error('Recording is already active');
    const Context = this.env.AudioContext || this.env.webkitAudioContext;
    if (!this.env.navigator?.mediaDevices?.getUserMedia || !Context) throw new Error('Microphone capture is unavailable');
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const generation = ++this.generation; this.state('requesting'); this.samples = 0; this.limited = false;
    this.abort = () => { void this.cancel(); }; signal?.addEventListener('abort', this.abort, { once: true }); this.signal = signal;
    try {
      const stream = await this.env.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (generation !== this.generation || signal?.aborted) { stream.getTracks().forEach(track => track.stop()); throw new DOMException('Cancelled', 'AbortError'); }
      this.stream = stream;
      let context; try { context = new Context({ sampleRate: 16000 }); } catch { context = new Context(); }
      this.context = context;
      let source; try { source = context.createMediaStreamSource(stream); }
      catch (error) { if (context.sampleRate === 16000) { await context.close?.().catch(() => {}); context = new Context(); this.context = context; source = context.createMediaStreamSource(stream); } else throw error; }
      this.source = source; this.rate = context.sampleRate;
      const analyser = context.createAnalyser(); analyser.fftSize = 1024; analyser.smoothingTimeConstant = 0; source.connect(analyser);
      this.analyser = analyser; this.levelBuffer = new Float32Array(analyser.fftSize);
      this.segmenter = new SpeechSegmenter({ sampleRate: this.rate, maxSeconds: this.segmentSeconds, minSeconds: Math.min(20, this.segmentSeconds / 2) });
      const sink = context.createGain(); sink.gain.value = 0; sink.connect(context.destination); this.sink = sink;
      await this.connectProcessor(context, source, sink, generation);
      if (generation !== this.generation || signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (context.state === 'suspended') await context.resume?.().catch(() => {});
      this.ended = () => { if (generation === this.generation && this.phase === 'recording') this.onLimit('ended'); };
      for (const track of stream.getAudioTracks?.() ?? stream.getTracks()) track.addEventListener?.('ended', this.ended, { once: true });
      this.accepting = true; this.state('recording');
      return true;
    } catch (error) { if (generation === this.generation) { await this.release(); this.state('idle'); } throw error; }
  }
  async connectProcessor(context, source, sink, generation) {
    const accept = data => this.accept(data, generation); const { AudioWorkletNode, Blob, URL } = this.env;
    if (context.audioWorklet && AudioWorkletNode && Blob && URL?.createObjectURL) {
      const url = URL.createObjectURL(new Blob([PCM_WORKLET], { type: 'application/javascript' }));
      try {
        await context.audioWorklet.addModule(url);
        const node = new AudioWorkletNode(context, 'lv-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
        node.port.onmessage = event => accept(event.data); source.connect(node); node.connect(sink); this.processor = node; return;
      } catch { /* A restrictive page policy may refuse blob worklets; fall back below. */ } finally { URL.revokeObjectURL?.(url); }
    }
    if (typeof context.createScriptProcessor !== 'function') throw new Error('Microphone capture is unavailable');
    const node = context.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = event => accept(new Float32Array(event.inputBuffer.getChannelData(0)));
    source.connect(node); node.connect(sink); this.processor = node;
  }
  accept(data, generation) {
    if (generation !== this.generation || !this.accepting || !(data instanceof Float32Array) || !data.length) return;
    const limit = Math.round(this.maxSeconds * this.rate); const room = limit - this.samples; if (room <= 0) return;
    const chunk = data.length > room ? data.subarray(0, room) : data; this.samples += chunk.length;
    for (const segment of this.segmenter.push(chunk)) this.emit(segment);
    if (this.samples >= limit && !this.limited) { this.limited = true; this.onLimit('duration'); }
  }
  encode(segment) { return encodeWave(segment.sampleRate === 16000 ? segment.samples : resampleMono([segment.samples], segment.sampleRate)); }
  emit(segment) { if (!segment.speech) return; try { this.onSegment(this.encode(segment)); } catch { /* the owner reports its own failures */ } }
  level() {
    if (!this.analyser || this.phase !== 'recording') return 0;
    const buffer = this.levelBuffer; this.analyser.getFloatTimeDomainData(buffer);
    let sum = 0; for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
    return levelFromRms(Math.sqrt(sum / buffer.length));
  }
  elapsed() { return this.samples / this.rate; }
  stop() {
    if (this.stopping) return this.stopping;
    if (this.phase !== 'recording') return Promise.reject(new Error('No active recording'));
    const generation = this.generation; this.accepting = false; this.state('decoding');
    this.stopping = (async () => {
      try {
        this.detach(); this.stream?.getTracks().forEach(track => track.stop());
        const segment = this.segmenter.flush();
        if (generation !== this.generation || this.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        return segment?.speech ? this.encode(segment) : null;
      } finally { if (generation === this.generation) { await this.release(); this.state('idle'); } this.stopping = undefined; }
    })();
    return this.stopping;
  }
  detach() {
    const processor = this.processor; this.processor = undefined;
    if (processor) { if (processor.port) processor.port.onmessage = null; processor.onaudioprocess = null; try { processor.disconnect(); } catch {} }
    try { this.source?.disconnect(); } catch {}
  }
  async release() {
    this.accepting = false; this.detach();
    this.signal?.removeEventListener('abort', this.abort); this.signal = undefined;
    for (const track of this.stream?.getTracks() ?? []) { track.removeEventListener?.('ended', this.ended); track.stop(); }
    this.stream = undefined; this.source = undefined; this.analyser = undefined; this.sink = undefined; this.segmenter = undefined;
    const context = this.context; this.context = undefined;
    if (context && context.state !== 'closed') await context.close().catch(() => {});
  }
  async cancel() { ++this.generation; await this.release(); this.state('idle'); }
  async dispose() { await this.cancel(); }
}
