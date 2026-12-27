// DeepSeek Chat Completions and time-billed ASR use the same official account.
// Never accept an ASR URL or file path from a Telegram update.
import { readResponseJsonBounded } from './http-utils.js'

const origin = 'https://api.deepseek.com'
export const isOfficial = route => typeof route.baseUrl === 'string' && [origin, origin + '/v1'].includes(route.baseUrl.replace(/\/+$/, ''))
export const isDeepSeekSpeech = route => route.task === 'transcription' && route.protocol === 'deepseek-asr'

export function deepSeekOptions(maxTokens, effort) {
  return {
    max_tokens: maxTokens,
    ...(effort === 'none' || effort === 'off' ? { thinking: { type: 'disabled' } }
      : effort ? { thinking: { type: 'enabled' }, reasoning_effort: effort } : {}),
  }
}

function wav(pcm) {
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24)
  header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

async function prepare(audio, signal, ffmpegPath) {
  const { bytes, duration, kind } = audio
  if (kind === 'voice' && duration > 0 && duration <= 120 && bytes.length <= 8 * 1024 * 1024
    && bytes.toString('latin1', 0, 4) === 'OggS' && bytes.subarray(0, 64).includes('OpusHead')) {
    return [new Blob([bytes], { type: 'audio/ogg' })]
  }
  // MP4 is never posted here. Use only the first audio stream, and split
  // longer recordings into two equal parts below the service's 120s limit.
  const { decodeNoteAudio } = await import('./remote-shared/video-frames.js')
  const pcm = await decodeNoteAudio({ bytes, signal, ffmpegPath, format: kind === 'voice' ? 'ogg' : 'mov' })
  if (!pcm.length || pcm.length > 180 * 32000) throw new Error('media')
  const step = pcm.length > 120 * 32000 ? Math.ceil(pcm.length / 4) * 2 : pcm.length
  const files = []
  for (let offset = 0; offset < pcm.length; offset += step) {
    files.push(new Blob([wav(pcm.subarray(offset, offset + step))], { type: 'audio/wav' }))
  }
  return files
}

export async function speech({ fetchFn, route, apiKey, audio, signal, authorize, beforeUpload }) {
  if (!isOfficial(route) || !isDeepSeekSpeech(route)) throw new Error('transcription')
  const files = await prepare(audio, signal, route.ffmpegPath ?? '/usr/bin/ffmpeg')
  const texts = []
  let seconds = 0
  for (const file of files) {
    authorize()
    signal.throwIfAborted()
    const body = new FormData()
    body.set('file', file, file.type === 'audio/ogg' ? 'note.ogg' : 'note.wav')
    if (file === files[0]) beforeUpload?.()
    const response = await fetchFn(origin + '/v1/tools/asr', {
      method: 'POST', redirect: 'error', body, signal,
      headers: { authorization: 'Bearer ' + apiKey },
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('transcription')
    }
    const result = await readResponseJsonBounded(response, 256 * 1024)
    if (!Number.isSafeInteger(result.duration_ms) || result.duration_ms <= 0 || result.duration_ms > 120000
      || typeof result.text !== 'string') throw new Error('transcription')
    seconds += Math.ceil(result.duration_ms / 1000)
    if (result.text.trim()) texts.push(result.text.trim())
  }
  return { text: texts.join(' '), usagePresent: true, seconds }
}
