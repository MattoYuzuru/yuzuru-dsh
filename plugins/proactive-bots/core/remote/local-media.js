import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

// A seekable descriptor works for regular MP4 files with the index at the end.
// Unlink before writing private data. No filename, protocol or option from chat
// reaches the decoder; in particular, it cannot fetch playlists or MOV drefs.
async function decodeAudio(bytes, format, signal) {
  const binary = decoderPath();
  if (!binary) throw new LocalFailure('transcription');
  const dir = await mkdtemp(path.join(tmpdir(), 'dots-note-'));
  let writer, reader;
  try {
    const file = path.join(dir, 'input');
    writer = await open(file, 'wx', 0o600);
    reader = await open(file, 'r');
    await unlink(file);
    await writer.writeFile(bytes, { signal });
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(20_000);
    const opts = format === 'mov'
      ? ['-enable_drefs', '0', '-use_absolute_path', '0', '-codec_whitelist', 'aac,opus,libopus']
      : ['-codec_whitelist', 'opus,libopus'];
    return await new Promise((resolve, reject) => {
      const child = spawn(binary, [
        '-nostdin', '-hide_banner', '-v', 'error', '-xerror', '-max_alloc', '33554432',
        '-threads', '1', '-max_streams', '8', '-protocol_whitelist', 'fd', '-f', format, ...opts, '-i', 'fd:',
        '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1',
      ], {
        cwd: dir, env: {}, stdio: [reader.fd, 'pipe', 'ignore'], windowsHide: true,
        signal: AbortSignal.any([signal, timeout]), killSignal: 'SIGKILL',
      });
      const chunks = [];
      let size = 0;
      let failed = false;
      child.once('error', () => { failed = true; });
      child.stdout.once('error', () => { failed = true; child.kill('SIGKILL'); });
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > PCM_RATE * MAX_SECONDS) {
          failed = true;
          child.kill('SIGKILL');
        } else chunks.push(chunk);
      });
      child.once('close', code => {
        if (timeout.aborted) return reject(new LocalFailure('timeout'));
        if (failed || code !== 0 || !size || size % 2) return reject(new LocalFailure('media'));
        resolve(Buffer.concat(chunks, size));
      });
    });
  } finally {
    await Promise.allSettled([reader?.close(), writer?.close()]);
    await rm(dir, { recursive: true, force: true });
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
  return refs;
}

export async function prepareMedia(services, media, botId, signal) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(media.bytes) || !media.bytes.length || media.bytes.length > 12 * MiB ||
      typeof media.mime !== 'string') throw new LocalFailure('media');
  if (media.kind === 'photo') return { attachments: await attachPhoto(services, media, botId, signal) };
  const pcm = await decodeAudio(media.bytes, audioFormat(media), signal);
  try {
    return { transcript: await transcribe(services, pcm, signal) };
  } catch {
    throw new LocalFailure('transcription');
  }
}
