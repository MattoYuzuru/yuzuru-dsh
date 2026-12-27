import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { transcribeLocally } from '../src/cloud-speech.js'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'

const media = { bytes: Buffer.from('OggS-fake-audio'), kind: 'voice', mime: 'audio/ogg', duration: 1 }
const fakeFfmpeg = `test -s input || exit 1
printf '%s' "$PWD" > "$0.cwd"
dd if=/dev/zero of=speech.wav bs=64 count=1 2>/dev/null`
const fakeWhisper = `test -s speech.wav || exit 1
test -z "$DSH_DOTS_TEST_PRIVATE" || exit 1
case "$*" in *"-ng -nt -np -nf"*" -t 2 -p 1 -l auto "*) ;; *) exit 2 ;; esac
printf 'Пример расшифровки\\n'`

function fixture(t, whisper = fakeWhisper, ffmpeg = fakeFfmpeg) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'speech-fixture-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = (name, body) => {
    const path = join(dir, name)
    fs.writeFileSync(path, body, { mode: 0o700 })
    return path
  }
  return {
    enabled: true, ffmpegPath: file('ffmpeg', '#!/bin/sh\nset -e\n' + ffmpeg),
    binaryPath: file('whisper', '#!/bin/sh\nset -e\n' + whisper),
    modelPath: file('test-model.bin', 'synthetic weights'), threads: 2,
  }
}

function cleaned(config) {
  const workspace = fs.readFileSync(config.ffmpegPath + '.cwd', 'utf8')
  assert.equal(fs.existsSync(workspace), false)
}

test('CPU speech job uses private short-lived files and strips inherited service environment', async t => {
  const config = fixture(t)
  process.env.DSH_DOTS_TEST_PRIVATE = 'fixture'
  try {
    assert.equal(await transcribeLocally(config, media), 'Пример расшифровки')
    cleaned(config)
  } finally { delete process.env.DSH_DOTS_TEST_PRIVATE }
})

test('Local-only mode does not contact the configured API on failure and sends only the transcript to chat', async t => {
  const localSpeech = fixture(t)
  const config = { telegramRemote: {
    ownerId: '111', enabled: true, routeIds: ['text'], transcriptionRouteId: 'speech', localSpeech,
  } }
  const llmClient = {
    selectRoutes: () => [{ id: 'text', model: 'chat', tier: 'cash' }],
    completeRemote: async request => { requests.push(request); return 'Получил' },
  }
  const requests = []
  const app = createDotsCloudServer({ config, vault: new VaultBroker(), llmClient })
  t.after(() => app.close())
  const adapter = createCloudAdapter({ ...app, config })
  const ask = () => adapter.ask({ botId: 'cloud', channelId: 'pair', modelId: 'text', media })
  const answer = await ask()
  assert.equal(answer.transcript, 'Пример расшифровки')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].routeId, 'text')
  assert.equal(requests[0].messages.at(-1).content, answer.transcript)
  assert.ok(!JSON.stringify(requests).includes('fake-audio'))
  localSpeech.binaryPath = 'relative'
  await assert.rejects(ask(), { code: 'transcription', message: 'transcription' })
  localSpeech.enabled = 'true'
  await assert.rejects(ask(), { code: 'transcription' })
  assert.equal(requests.length, 1)
})

test('Bad inputs, oversized models, child failure and excessive output fail closed without diagnostics', async t => {
  const config = fixture(t, 'printf "error-details" >&2; exit 1')
  await assert.rejects(transcribeLocally(config, media), { message: 'transcription' })
  cleaned(config)
  for (const input of [{ duration: 181 }, { bytes: Buffer.from('not-ogg-at-all') }, { kind: 'photo' }]) {
    await assert.rejects(transcribeLocally(config, { ...media, ...input }), { code: 'media' })
  }
  fs.truncateSync(config.modelPath, 257 * 1024 * 1024)
  await assert.rejects(transcribeLocally(config, media), { code: 'transcription' })
  const noisy = fixture(t, 'dd if=/dev/zero bs=1024 count=100')
  await assert.rejects(transcribeLocally(noisy, media), { code: 'transcription' })
  cleaned(noisy)
})

test('One worker, cancellation, timeout, and cleanup apply across independent requests', { timeout: 5000 }, async t => {
  const config = fixture(t, 'exec /bin/sleep 15')
  const controller = new AbortController()
  const pending = assert.rejects(transcribeLocally(config, media, controller.signal), { name: 'AbortError' })
  await assert.rejects(transcribeLocally(config, media), { code: 'transcription' })
  for (let n = 0; n < 100 && !fs.existsSync(config.ffmpegPath + '.cwd'); ++n) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  controller.abort()
  await pending
  cleaned(config)
  await assert.rejects(transcribeLocally({ ...config, timeoutMs: 200 }, media), { code: 'timeout' })
  cleaned(config)
})

const real = ['/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(path => fs.existsSync(path))
test('Installed ffmpeg decodes generated Ogg and seekable MP4 to mono 16 kHz 16-bit WAV, rejects false duration', {
  skip: real ? false : 'Optional system ffmpeg unavailable',
}, async t => {
  const config = fixture(t, `test "$(head -c 4 speech.wav)" = 'RIFF'
size=$(wc -c <speech.wav)
test "$size" -gt 30000 && test "$size" -lt 34000 || exit 1
` + fakeWhisper)
  config.ffmpegPath = real
  const synth = (seconds, fmt, codec) => execFileSync(real, [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=' + seconds,
    '-threads', '1', '-c:a', codec, '-f', fmt, ...(fmt === 'mp4' ? ['-movflags', 'frag_keyframe+empty_moov'] : []), 'pipe:1',
  ], { env: { PATH: '/usr/bin:/bin' }, timeout: 15000, maxBuffer: 8 * 1024 * 1024 })
  const voice = { ...media, bytes: synth(1, 'ogg', 'libopus') }
  assert.equal(await transcribeLocally(config, voice), 'Пример расшифровки')
  const note = { ...media, kind: 'video_note', mime: 'video/mp4', bytes: synth(1, 'mp4', 'aac') }
  assert.equal(await transcribeLocally(config, note), 'Пример расшифровки')
  await assert.rejects(transcribeLocally(config, { ...media, bytes: synth(182, 'ogg', 'libopus') }), { code: 'media' })
})

test('Local voice and video opt out on the complete recognition before the model excerpt and history lookup', async t => {
  const localSpeech = fixture(t, `printf 'Вопрос о цене. '
printf '%012100d' 0 | tr '0' 'x'
printf ' Без… па́мяти, пожалуйста.'`)
  const config = { telegramRemote: {
    ownerId: '111', enabled: true, routeIds: ['text'], localSpeech,
  } }
  const requests = []
  const llmClient = {
    selectRoutes: () => [{ id: 'text', model: 'chat', tier: 'cash' }],
    completeRemote: async request => { requests.push(request); return 'Получил' },
  }
  const app = createDotsCloudServer({ config, vault: new VaultBroker(), llmClient })
  t.after(() => app.close())
  const adapter = createCloudAdapter({ ...app, config })
  const selected = { botId: 'cloud', channelId: 'pair', modelId: 'text' }
  await adapter.ask({ ...selected, text: 'Начальный обмен' })
  const before = await adapter.history(selected)
  for (const recording of [media, { kind: 'video_note', bytes: Buffer.from('0000ftyp-fake'), duration: 1, mime: 'video/mp4' }]) {
    const reply = await adapter.ask({ ...selected, media: recording })
    assert.equal(reply.saved, false)
    assert.match(reply.mediaNote, /Без памяти/)
    assert.equal(reply.transcript.length, 12000)
    assert.match(reply.transcript, /^Вопрос о цене/)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Начальный обмен|пожалуйста|fake/)
    assert.deepEqual(await adapter.history(selected), before)
    cleaned(localSpeech)
  }
  assert.equal(requests.length, 3)
})
