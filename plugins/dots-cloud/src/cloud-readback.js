import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { shouldSkipMemory } from './memory-choices.js'
import { withoutGeneratedLinks } from './remote-shared/answer-links.js'

const error = () => new Error('readback unavailable')
const sampleRate = 22050
const maxText = 1200
const installed = {
  python: '/opt/dots-piper/bin/python', worker: '/opt/dots-readback/speak.py',
  models: '/opt/dots-voices', ffmpeg: '/usr/bin/ffmpeg',
}
const numbers = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ')
const tens = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят']
const number = n => numbers[n] || [tens[Math.floor(n / 10)], n % 10 ? numbers[n % 10] : ''].join(' ').trim()

// Only the already-scrubbed assistant body is eligible, never its title,
// transcript, links, history, UI text or user-supplied command arguments.
export function readbackText(value) {
  if (typeof value !== 'string' || value.length > 16000 || shouldSkipMemory(value)) return
  const prose = withoutGeneratedLinks(value
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, ' ')
    .replace(/<[^>\n]{1,200}>|(?<!\S)\S+@\S+/gu, ' '))
    .replace(/[\p{C}<>[\]{}|*_~`#]+/gu, ' ')
    .replace(/\b([1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3}){1,3})\b/gu, n => n.replace(/\s/gu, ''))
    .replace(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/gu,
      (_, h, m) => number(+h) + ' ' + (+m < 10 ? 'ноль ' : '') + number(+m))
    .replace(/\s+/gu, ' ').trim()
  if (!/[а-яё]/iu.test(prose)) return
  if (prose.length <= maxText) return { text: prose, excerpt: false }
  const head = prose.slice(0, maxText - 1)
  const sentence = Math.max(...[...head.matchAll(/[.?!…](?= )/gu)].map(match => match.index + 1))
  const end = sentence >= maxText / 2 ? sentence : head.lastIndexOf(' ')
  if (end < 1) return
  return { text: head.slice(0, end) + (end === sentence ? '' : '…'), excerpt: true }
}

// Piper and ffmpeg run sequentially, with bounded in-memory pipes. Neither
// inherits the service environment or receives the answer on its command line.
function pipe(path, args, data, limit, signal, memoryMiB) {
  signal.throwIfAborted()
  const command = process.platform === 'linux'
    ? ['/usr/bin/prlimit', '--core=0', '--fsize=0', '--as=' + (memoryMiB * 1024 * 1024), '--', path, ...args]
    : [path, ...args]
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd: '/', stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      env: { PATH: '/usr/bin:/bin', HOME: '/', LANG: 'C.UTF-8', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
    })
    let failed = false, size = 0
    const chunks = []
    const stop = () => {
      failed = true
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.on('error', () => { failed = true })
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > limit) return stop()
      chunks.push(chunk)
    })
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (failed || code !== 0 || signal.aborted || !size) return reject(error())
      resolve(Buffer.concat(chunks, size))
    })
    child.stdin.end(data)
  })
}

let busy = false

// Runtime paths are fixed in the service. Only isolated development checks
// supply a different installation. Config and Telegram cannot name binaries.
export async function localReadback(config, runtime = installed) {
  if (config?.enabled !== true || !['denis', 'natasha'].includes(config.voice)) return
  const { python, worker, models, ffmpeg } = runtime
  const model = join(models, 'ru_RU-' + config.voice + '-medium.onnx')
  try {
    const manifest = await readFile(join(dirname(worker), 'voices.sha256'), 'utf8')
    for (const file of [python, ffmpeg, worker, model, model + '.json']) {
      const info = await stat(file)
      if (!info.isFile() || !info.size || info.mode & 0o002) return
      await access(file, file === python || file === ffmpeg ? constants.X_OK : constants.R_OK)
      if (file === model || file === model + '.json') {
        if (info.size > (file === model ? 64_000_000 : 8192)) return
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(file, { end: info.size - 1 })) hash.update(chunk)
        if (!manifest.split('\n').includes(hash.digest('hex') + '  ' + basename(file))) return
      }
    }
  } catch { return }
  return async (text, signal = AbortSignal.timeout(45_000)) => {
    if (busy || typeof text !== 'string' || !text || text.length > maxText || /[<>[\]]/.test(text)) throw error()
    busy = true
    try {
      const pcm = await pipe(python, ['-IB', worker, model], text, sampleRate * 2 * 180, signal, 1280)
      if (pcm.length % 2 || pcm.length <= 4410) throw error()
      const ogg = await pipe(ffmpeg, [
        '-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-filter_threads', '1',
        '-protocol_whitelist', 'pipe', '-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', 'pipe:0',
        '-map_metadata', '-1', '-ar', '48000', '-ac', '1', '-c:a', 'libopus', '-application', 'voip',
        '-b:a', '32k', '-threads', '1', '-f', 'ogg', 'pipe:1',
      ], pcm, 1024 * 1024, signal, 768)
      if (ogg.toString('latin1', 0, 4) !== 'OggS' || ogg.toString('latin1', 28, 36) !== 'OpusHead') throw error()
      return ogg
    } catch { throw error() }
    finally { busy = false }
  }
}
