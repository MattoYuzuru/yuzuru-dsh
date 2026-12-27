import { spawn } from 'node:child_process'
import { access, chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const MiB = 1024 * 1024
const WAV_LIMIT = 44 + 180 * 16000 * 2
const error = (code = 'transcription') => Object.assign(new Error(code), { code })
let busy = false

async function localFile(path, executable = false) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw error()
  const file = await stat(path)
  if (!file.isFile() || !file.size || file.mode & 0o002) throw error()
  if (!executable && (file.size > 256 * MiB || /\.en[.-]/i.test(path))) throw error()
  await access(path, executable ? constants.X_OK : constants.R_OK)
  return path
}

// No shell, inherited service environment, network input or tool diagnostics in errors.
// Linux prlimit applies to only this new child. Capture a bounded transcript on stdout.
function execute(path, args, { cwd, signal, decode, threads }) {
  signal.throwIfAborted()
  const limit = decode ? 768 : 1280
  const command = process.platform === 'linux'
    ? ['/usr/bin/prlimit', `--as=${limit * MiB}`, '--core=0', `--fsize=${WAV_LIMIT + 65536}`, '--', path, ...args]
    : [path, ...args]
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd, stdio: ['ignore', 'pipe', 'ignore'], shell: false,
      env: {
        PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8',
        OMP_NUM_THREADS: String(threads), OPENBLAS_NUM_THREADS: '1',
      },
    })
    let failed = false
    const chunks = []
    let size = 0
    const stop = () => {
      failed = true
      child.kill('SIGKILL')
    }
    const timer = decode ? setTimeout(stop, 15000) : null
    signal.addEventListener('abort', stop, { once: true })
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > 48 * 1024) return stop()
      chunks.push(chunk)
    })
    child.stdout.on('error', stop)
    child.on('error', () => { failed = true })
    // Wait for process exit and closed descriptors before unlinking private files.
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      if (failed || code !== 0 || signal.aborted) return reject(error())
      resolve(Buffer.concat(chunks).toString('utf8').trim())
    })
  })
}

/** One CPU job per daemon. WAV file length bounds decoded duration independently of Telegram metadata. */
export async function transcribeLocally(config, media, signal) {
  if (busy || config?.enabled !== true) throw error()
  const { bytes, kind, mime, duration } = media || {}
  if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > 12 * MiB ||
    !Number.isFinite(duration) || duration < 0 || duration > 180) throw error('media')
  const ogg = kind === 'voice' && mime === 'audio/ogg' && bytes.toString('latin1', 0, 4) === 'OggS'
  const mov = kind === 'video_note' && mime === 'video/mp4' && bytes.toString('latin1', 4, 8) === 'ftyp'
  if (!ogg && !mov) throw error('media')
  const { threads = 2, language = 'auto', timeoutMs = 120000 } = config
  if (![1, 2].includes(threads) || typeof language !== 'string' || !/^(?:auto|[a-z]{2})$/.test(language)
    || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw error()
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
  let cwd
  busy = true
  try {
    combined.throwIfAborted()
    const ffmpeg = await localFile(config.ffmpegPath, true)
    const whisper = await localFile(config.binaryPath, true)
    const model = await localFile(config.modelPath)
    cwd = await mkdtemp(join(tmpdir(), 'dots-speech-'))
    await chmod(cwd, 0o700)
    // A seekable private input also supports MP4 with moov at the end. Strict demuxer,
    // disabled MOV references and a file-only protocol whitelist exclude playlists/URLs.
    await writeFile(join(cwd, 'input'), bytes, { flag: 'wx', mode: 0o600, signal: combined })
    const child = { cwd, signal: combined, threads }
    await execute(ffmpeg, [
      '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '33554432', '-threads', '1', '-filter_threads', '1',
      '-protocol_whitelist', 'file', '-f', ogg ? 'ogg' : 'mov',
      ...(mov ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
      '-i', 'input', '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-t', '181',
      '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '-threads', '1', '-bitexact',
      '-fs', String(WAV_LIMIT + 32000), '-f', 'wav', 'speech.wav',
    ], { ...child, decode: true })
    const wav = await stat(join(cwd, 'speech.wav'))
    if (!wav.isFile() || wav.size <= 44 || wav.size > WAV_LIMIT) throw error('media')
    const transcript = await execute(whisper, [
      '-ng', '-nt', '-np', '-nf', '-bo', '1', '-bs', '1', '-t', String(threads), '-p', '1',
      '-l', language, '-m', model, '-f', 'speech.wav',
    ], child)
    combined.throwIfAborted()
    if (!transcript || transcript.includes('\u0000')) throw error()
    // The child output is already bounded to 48 KiB. Check the entire speech
    // for a privacy request in the adapter before clipping the chat excerpt.
    return transcript
  } catch (cause) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    if (deadline.aborted) throw error('timeout')
    throw error(cause?.code === 'media' ? 'media' : 'transcription')
  } finally {
    try {
      if (cwd) await rm(cwd, { force: true, recursive: true, maxRetries: 2 }).catch(() => { throw error() })
    } finally { busy = false }
  }
}
