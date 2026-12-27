// Shared by the desktop and cloud adapters. Only the host chooses ffmpegPath.
// The input has no external filename or URL and the output has a hard byte cap.
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const inspect = promisify(execFile);
const MAX_INPUT = 12 * 1024 * 1024;
const MAX_FRAME = 512 * 1024;
const MAX_AUDIO = 32000 * 180;
const failure = code => Object.assign(new Error(code), { code });

async function inputProtocol(binary, cwd, signal) {
  // Probe the executable, never the media. Older FFmpeg (e.g. on Linux)
  // can seek to an MP4's trailing index using cache:pipe with no file: access.
  const { stdout } = await inspect(binary, ['-v', 'quiet', '-protocols'], {
    env: {}, cwd, signal, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, windowsHide: true,
  });
  const protocols = new Set(stdout.split('Output:')[0].split(/\s+/));
  if (protocols.has('fd')) return { args: ['-protocol_whitelist', 'fd'], url: 'fd:' };
  if (!protocols.has('pipe') || !protocols.has('cache')) throw failure('media');
  return {
    args: ['-protocol_whitelist', 'cache,pipe', '-read_ahead_limit', String(MAX_INPUT)],
    url: 'cache:pipe:0',
  };
}

async function convert({ bytes, signal, ffmpegPath }, { format, codecs, output, maxBytes, video }) {
  if (typeof ffmpegPath !== 'string' || !path.isAbsolute(ffmpegPath)) throw failure('decoder');
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MAX_INPUT ||
      (format === 'mov' ? bytes.toString('latin1', 4, 8) !== 'ftyp'
        : format !== 'ogg' || bytes.toString('latin1', 0, 4) !== 'OggS')) throw failure('media');
  const deadline = AbortSignal.timeout(20_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const dir = await mkdtemp(path.join(tmpdir(), 'dots-note-'));
  let writer, reader;
  try {
    stop.throwIfAborted();
    // Distinguish a missing or incompatible binary from a bad recording.
    const protocol = await inputProtocol(ffmpegPath, dir, stop).catch(() => { throw failure('decoder'); });
    const file = path.join(dir, 'input');
    writer = await open(file, 'wx', 0o600);
    reader = await open(file, 'r');
    await unlink(file);
    await writer.writeFile(bytes, { signal: stop });
    stop.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, [
        '-nostdin', '-hide_banner', '-v', 'error', '-xerror', '-max_alloc', '33554432',
        '-threads', '1', '-filter_threads', '1', '-max_streams', '8', ...protocol.args, '-f', format,
        ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
        ...(video ? ['-max_pixels', '2097152'] : []),
        '-codec_whitelist', codecs, '-i', protocol.url, ...output, 'pipe:1',
      ], {
        cwd: dir, env: { TMPDIR: dir }, stdio: [reader.fd, 'pipe', 'ignore'], windowsHide: true,
        signal: stop, killSignal: 'SIGKILL',
      });
      const chunks = [];
      let size = 0, failed = false;
      child.once('error', () => { failed = true; });
      child.stdout.once('error', () => { failed = true; child.kill('SIGKILL'); });
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          failed = true;
          child.kill('SIGKILL');
        } else chunks.push(chunk);
      });
      child.once('close', code => {
        if (stop.aborted || failed || code !== 0 || !size) return reject(failure('media'));
        resolve(Buffer.concat(chunks, size));
      });
    });
  } catch (error) {
    throw failure(stop.aborted ? 'timeout' : error?.code === 'decoder' ? 'decoder' : 'media');
  } finally {
    await Promise.allSettled([reader?.close(), writer?.close()]);
    await rm(dir, { recursive: true, force: true });
  }
}

export async function decodeNoteAudio({ bytes, signal, ffmpegPath, format }) {
  const pcm = await convert({ bytes, signal, ffmpegPath }, {
    format, codecs: format === 'mov' ? 'aac,opus,libopus' : 'opus,libopus',
    output: ['-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-f', 's16le'],
    maxBytes: MAX_AUDIO,
  });
  if (pcm.length % 2) throw failure('media');
  return pcm;
}

export async function extractFrames({ bytes, signal, ffmpegPath, duration }) {
  // Prefer the measured audio duration. Never interpolate caller strings into
  // a filter graph. Select the first and one later frame without duplicating.
  const later = Number.isFinite(duration) ? Math.min(90, Math.max(0.1, duration / 2)) : 1;
  const filter = [
    "select='eq(n,0)+gte(t-start_t," + later.toFixed(3) + ")'",
    "scale=w='min(iw,640)':h='min(ih,640)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    'setsar=1', 'format=yuvj420p',
  ].join(',');
  const jpeg = await convert({ bytes, signal, ffmpegPath }, {
    format: 'mov', codecs: 'h264,hevc,mpeg4', video: true, maxBytes: 2 * MAX_FRAME,
    output: [
      '-map', '0:V:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-vf', filter,
      '-frames:v', '2', '-fps_mode', 'passthrough', '-threads', '1', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe',
    ],
  });
  const frames = [];
  const endMarker = Buffer.from([0xff, 0xd9]);
  for (let offset = 0; offset < jpeg.length;) {
    const end = jpeg.indexOf(endMarker, offset);
    if (frames.length === 2 || jpeg[offset] !== 0xff || jpeg[offset + 1] !== 0xd8 ||
        end < offset + 12 || end + 2 - offset > MAX_FRAME) throw failure('media');
    frames.push(jpeg.subarray(offset, end + 2));
    offset = end + 2;
  }
  return frames;
}
