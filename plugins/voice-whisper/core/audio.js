import { fail, plainObject } from './errors.js';

export const AUDIO_FORMAT = Object.freeze({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });

const PAD2_ALLOWED = 'AQgw';
const PAD1_ALLOWED = 'AEIMQUYcgkosw048';

function isCanonicalBase64(data, maxChars) {
  if (typeof data !== 'string' || !data.length || data.length > maxChars) return false;
  if ((data.length & 3) !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return false;
  if (data.endsWith('==')) return PAD2_ALLOWED.includes(data[data.length - 3]);
  if (data.endsWith('=')) return PAD1_ALLOWED.includes(data[data.length - 2]);
  return true;
}

/** Validate without converting, resampling, or redundant base64 re-encoding. */
export function validateWav(audio, { maxAudioSeconds = 120 } = {}) {
  if (!Number.isFinite(maxAudioSeconds) || maxAudioSeconds <= 0 || maxAudioSeconds > 600) {
    fail('INVALID_CONFIG', 'maxAudioSeconds must be within (0, 600]');
  }
  const maxBytes = 44 + Math.ceil(maxAudioSeconds * 32000);
  let bytes;
  let ownedFreshBuffer = false;
  let canonicalBase64;
  if (audio instanceof Uint8Array) {
    if (audio.byteLength > maxBytes) fail('AUDIO_TOO_LARGE', 'Audio exceeds configured duration limit');
    bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  } else {
    const data = typeof audio === 'string' ? audio
      : plainObject(audio) && (audio.format === undefined || audio.format === 'wav') ? audio.data : undefined;
    if (typeof data !== 'string' || !data.length || data.length > Math.ceil(maxBytes / 3) * 4) {
      fail('INVALID_AUDIO', 'Expected PCM16 mono 16 kHz WAV bytes or bounded base64');
    }
    if (!isCanonicalBase64(data, Math.ceil(maxBytes / 3) * 4)) {
      fail('INVALID_AUDIO', 'Audio base64 is not canonical');
    }
    bytes = Buffer.from(data, 'base64');
    ownedFreshBuffer = true;
    canonicalBase64 = data;
  }
  // Deliberately require the canonical 44-byte PCM header; accepting arbitrary chunks
  // makes duration/admission checks and malformed-file behavior needlessly ambiguous.
  if (bytes.length < 46 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 12) !== 'WAVE'
    || bytes.toString('ascii', 12, 16) !== 'fmt ' || bytes.readUInt32LE(16) !== 16
    || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1
    || bytes.readUInt32LE(24) !== 16000 || bytes.readUInt32LE(28) !== 32000
    || bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16
    || bytes.toString('ascii', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== bytes.length - 44
    || (bytes.length - 44) % 2) {
    fail('INVALID_AUDIO', 'Expected canonical PCM16 mono 16 kHz WAV');
  }
  const audioSeconds = (bytes.length - 44) / 32000;
  if (audioSeconds > maxAudioSeconds) fail('AUDIO_TOO_LARGE', 'Audio exceeds configured duration limit');
  // Compute lightweight PCM16 energy metrics in one linear pass (clamped >= -120 dBFS so JSON stays finite).
  const sampleCount = (bytes.length - 44) >> 1;
  let sumSq = 0;
  let peak = 0;
  for (let offset = 44; offset < bytes.length; offset += 2) {
    const sample = bytes.readInt16LE(offset) / 32768;
    const abs = sample < 0 ? -sample : sample;
    if (abs > peak) peak = abs;
    sumSq += sample * sample;
  }
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  const toDb = v => v > 1e-6 ? Math.max(-120, Math.round(20 * Math.log10(v) * 10) / 10) : -120;
  // Own a copy: a caller must not mutate queued data after it passes validation.
  return {
    bytes: ownedFreshBuffer ? bytes : Buffer.from(bytes),
    ...(canonicalBase64 ? { canonicalBase64 } : {}),
    audioSeconds,
    rmsDb: toDb(rms),
    peakDb: toDb(peak)
  };
}
