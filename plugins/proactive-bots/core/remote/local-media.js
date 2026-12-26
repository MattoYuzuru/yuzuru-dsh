import { accessSync, constants } from 'node:fs';
import { decodeNoteAudio, extractFrames } from './shared/video-frames.js';
import path from 'node:path';
import { getOptionalService } from '../shared/cordis-utils.js';
import { API_ROUTES, sniffRasterImageMime } from '../transport/http-controller.js';

const MiB = 1024 * 1024;
const PCM_RATE = 32000; // 16 kHz, mono, signed PCM16
const MAX_SECONDS = 180;
const IMAGE_EXTENSIONS = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);

// Only these codes cross into the transport. In particular, never attach the
// decoder's stderr, the provider's error body or an untrusted abort reason.
export class LocalFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function decoderPath() {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch {}
  }
  return null;
}

function audioFormat({ kind, bytes, mime, duration }) {
  if (!Number.isFinite(duration) || duration < 0 || duration > MAX_SECONDS) throw new LocalFailure('media');
  const contentType = mime?.split(';')[0].trim().toLowerCase();
  if (kind === 'voice' && ['audio/ogg', 'application/ogg', 'audio/opus'].includes(contentType)
      && bytes.toString('latin1', 0, 4) === 'OggS' && bytes.subarray(0, 64).includes('OpusHead')) return 'ogg';
  if (((kind === 'video_note' && contentType === 'video/mp4') ||
       (kind === 'voice' && ['audio/mp4', 'audio/x-m4a'].includes(contentType)))
      && bytes.toString('latin1', 4, 8) === 'ftyp') return 'mov';
  throw new LocalFailure('media');
}

async function decodeAudio(bytes, format, signal) {
  const ffmpegPath = decoderPath();
  if (!ffmpegPath) throw new LocalFailure('transcription');
  try {
    return await decodeNoteAudio({ bytes, format, signal, ffmpegPath });
  } catch (error) {
    throw new LocalFailure(error?.code === 'timeout' ? 'timeout' : 'media');
  }
}

// localVoice requires canonical WAV, without the extra chunks or unknown
// length fields normally emitted by a streaming WAV muxer.
function wave(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(PCM_RATE, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function transcribe(services, pcm, signal) {
  // A registered provider is not necessarily the owner's choice for Telegram.
  // Never send audio to the first service in an enumeration, or retry a
  // failed/empty local recognition with a different provider.
  const local = services.callManager?._getLocalVoice?.() ?? services.localVoice ?? getOptionalService(services.ctx, 'localVoice');
  const useLocal = typeof local?.transcribeCallChunk === 'function';
  const providerId = services.env?.DSH_DOTS_TELEGRAM_STT_PROVIDER?.trim();
  const stt = !useLocal && providerId ? getOptionalService(services.ctx, 'speechToText') : null;
  if (!useLocal && (typeof stt?.transcribe !== 'function' ||
      !(await stt.listProviders?.())?.some(p => p?.id === providerId))) throw new LocalFailure('transcription');
  const chunks = [];
  // Two equal chunks for long notes keep both below localVoice's 120s/4MiB caps.
  const stride = pcm.length > 120 * PCM_RATE ? Math.ceil(pcm.length / 4) * 2 : pcm.length;
  for (let offset = 0; offset < pcm.length; offset += stride) {
    signal.throwIfAborted();
    const audio = wave(pcm.subarray(offset, offset + stride));
    let result;
    if (useLocal) {
      result = await local.transcribeCallChunk({
        audio: audio.toString('base64'), previousText: chunks.join(' ').slice(-500), isPartial: false,
      }, signal);
    } else {
      const request = { audio, language: 'auto', providerId };
      const resolved = typeof stt.resolve === 'function' ? await stt.resolve(request) : request;
      if (resolved?.providerId && resolved.providerId !== providerId) throw new LocalFailure('transcription');
      signal.throwIfAborted();
      result = await stt.transcribe(resolved, signal);
    }
    const text = result?.text;
    if (!result?.filtered && typeof text === 'string' && text.trim()) chunks.push(text.trim());
  }
  const transcript = chunks.join(' ');
  if (!transcript || transcript.length > 16000) throw new LocalFailure('transcription');
  return transcript;
}

async function attachPhoto(services, { bytes, mime }, botId, signal) {
  signal.throwIfAborted();
  const mediaType = sniffRasterImageMime(bytes);
  const ext = IMAGE_EXTENSIONS.get(mediaType);
  const maxBytes = getOptionalService(services.ctx, 'attachments') ? 5 * MiB : 4 * MiB;
  if (!ext || mime !== mediaType || bytes.length > maxBytes) throw new LocalFailure('media');
  // Internal Request only, no HTTP client, owner session or caller-provided
  // URL. The ordinary Dots upload endpoint issues and scopes the reference.
  const response = await services.http.handleAttachments(new Request('http://dsh.internal' + API_ROUTES.ATTACHMENTS, {
    method: 'POST', signal,
    body: JSON.stringify({ botId, name: 'telegram.' + ext, mediaType, dataBase64: bytes.toString('base64') }),
  }));
  signal.throwIfAborted();
  const attachment = response.ok && (await response.json()).attachment;
  if (!attachment || attachment.kind !== 'image' || attachment.botId !== botId) throw new LocalFailure('media');
  const refs = [{ id: attachment.id }];
  const [verified] = services.resolveTrustedAttachments(refs, { botId, strictOwnership: true });
  if (verified?.kind !== 'image' || verified.botId !== botId || verified.mediaType !== mediaType) throw new LocalFailure('media');
  return [{ id: verified.id, kind: 'image', sizeBytes: verified.sizeBytes }];
}

export async function videoAttachments(services, media, botId, signal, duration) {
  const frames = await extractFrames({ bytes: media.bytes, duration, signal, ffmpegPath: decoderPath() });
  const attachments = [];
  for (const bytes of frames) {
    const refs = await attachPhoto(services, { bytes, mime: 'image/jpeg' }, botId, signal);
    attachments.push(...refs);
  }
  return attachments;
}

export async function prepareMedia(services, media, botId, signal) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(media.bytes) || !media.bytes.length || media.bytes.length > 12 * MiB ||
      typeof media.mime !== 'string') throw new LocalFailure('media');
  if (media.kind === 'photo') return { attachments: await attachPhoto(services, media, botId, signal) };
  const pcm = await decodeAudio(media.bytes, audioFormat(media), signal);
  try {
    return { transcript: await transcribe(services, pcm, signal), duration: pcm.length / PCM_RATE };
  } catch {
    throw new LocalFailure('transcription');
  }
}
