import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parseConfigYaml } from '../src/config.js'
import { createDotsCloudServer } from '../src/server.js'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { VaultBroker } from '../src/vault.js'

const channelId = randomUUID()
const turn = { channelId, botId: 'cloud', modelId: 'flash', effort: 'low', text: 'Привет' }
const executable = ['/opt/homebrew/bin', '/usr/bin', '/usr/local/bin'].map(dir => join(dir, 'ffmpeg')).find(p => existsSync(p))

test('dedicated Telegram vault dry-run never collects other credentials or creates bridge authentication files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dedicated-vault-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const input = join(dir, 'input.json')
  const script = fileURLToPath(new URL('../scripts/sync-vault-to-cloud.mjs', import.meta.url))
  const env = { HOME: dir, DSH_DOTS_AUTH_FILE: join(dir, 'bridge.json'), OPENAI_API_KEY: randomUUID() }
  const run = (...args) => spawnSync(process.execPath, [script, '--dry-run', '--telegram-only', ...args], { env, encoding: 'utf8' })
  const secrets = { telegram_bot_token: '123456789:' + randomUUID(), deepseek_api_key: randomUUID() }
  writeFileSync(input, JSON.stringify(secrets), { mode: 0o600 })
  const result = run('--input', input)
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout).allowedKeys, ['deepseek_api_key', 'telegram_bot_token'])
  assert.equal(existsSync(env.DSH_DOTS_AUTH_FILE), false)
  for (const val of Object.values(secrets)) assert.equal((result.stdout + result.stderr).includes(val), false)
  assert.notEqual(run().status, 0)
  assert.notEqual(run('--input', input, '--generate-auth').status, 0)
  writeFileSync(input, JSON.stringify({ ...secrets, extra: randomUUID() }))
  assert.notEqual(run('--input', input).status, 0)
})

function fixture(t) {
  const config = parseConfigYaml(readFileSync(new URL('../config/telegram-deepseek.example.yaml', import.meta.url), 'utf8'))
  assert.equal(config.telegramRemote.enabled, false)
  assert.equal(config.llm.allowCashFallback, false)
  assert.equal(config.telegramRemote.transcriptionRouteId, undefined)
  assert.equal(config.telegramRemote.localSpeech.enabled, false)
  Object.assign(config.telegramRemote, { enabled: true, ownerId: '11', transcriptionRouteId: 'speech', ffmpegPath: executable })
  config.llm.allowCashFallback = true
  config.llm.routes[2].ffmpegPath = executable
  const vault = new VaultBroker()
  const key = randomUUID()
  vault.setSecret('deepseek_api_key', key)
  const app = createDotsCloudServer({ config, vault })
  const requests = []
  app.llmClient.fetchFn = async (endpoint, init) => {
    const ok = init.headers.authorization === 'Bearer ' + key && init.redirect === 'error'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    requests.push({ endpoint, ok, body })
    if (endpoint.endsWith('/tools/asr')) return Response.json({ text: 'Что на фото?', duration_ms: 1201 })
    return Response.json({
      choices: [{ message: { content: 'Ответ', reasoning_content: 'private' } }],
      usage: { prompt_tokens: 100, completion_tokens: 100 },
    })
  }
  t.after(() => app.close())
  return { app, config, requests, adapter: createCloudAdapter({ ...app, config }) }
}

test('DeepSeek Cloud example gates cash, image and thinking controls without leaking private reasoning', async t => {
  const { adapter, app, requests } = fixture(t)
  assert.equal((await adapter.describe()).modelId, 'flash')
  assert.deepEqual((await adapter.describe()).models.map(m => m.id), ['flash', 'pro'])
  assert.deepEqual(app.llmClient.selectRoutes(), [])
  const photo = { kind: 'photo', mime: 'image/jpeg', bytes: Buffer.from([255, 216, 255, 85]) }
  const reply = await adapter.ask({ ...turn, effort: 'max', media: photo })
  assert.equal(reply.text, 'Ответ')
  assert.equal(requests[0].endpoint, 'https://api.deepseek.com/chat/completions')
  assert.equal(requests[0].ok, true)
  const body = requests[0].body
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.reasoning_effort, 'max')
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.equal(body.max_tokens, 4096)
  assert.equal(body.max_completion_tokens, undefined)
  assert.equal(body.messages.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,' + photo.bytes.toString('base64'))
  await assert.rejects(adapter.ask({ ...turn, modelId: 'pro', media: photo }), { code: 'vision' })
  await adapter.ask({ ...turn, modelId: 'pro', effort: 'none' })
  assert.equal(requests[1].body.model, 'deepseek-v4-pro')
  assert.deepEqual(requests[1].body.thinking, { type: 'disabled' })
  assert.equal(requests[1].body.reasoning_effort, undefined)
  assert.doesNotMatch(JSON.stringify(requests), /private/)
  const route = app.llmClient.routes[0]
  route.baseUrl = 'https://proxy.invalid'
  await assert.rejects(adapter.ask(turn), { code: 'budget' })
  assert.equal(requests.length, 2)
})

test('DeepSeek native ASR: explicit same-key mode and per-started-second accounting', async t => {
  const { adapter, app, requests } = fixture(t)
  const media = { kind: 'voice', duration: 2, bytes: Buffer.from('OggS-OpusHead'), mime: 'audio/ogg' }
  const reply = await adapter.ask({ ...turn, media })
  assert.equal(reply.transcript, 'Что на фото?')
  assert.equal(requests[0].endpoint, 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(requests[0].ok, true)
  assert.equal(requests[0].body.get('file').type, 'audio/ogg')
  assert.match(requests[1].body.messages.at(-1).content, /Что на фото/)
  assert.ok(Math.abs(app.llmClient.spentCashTodayUsd - (2 * 0.116 / 3600 + 0.00015)) < 1e-10)
  app.llmClient.dailyCashBudgetUsd = 0.002
  await assert.rejects(adapter.ask({ ...turn, media }), { code: 'budget' })
  assert.equal(requests.length, 2)
})

test('Cloud video notes send WAV only to ASR and opt-in bounded JPEGs only to visual Flash', {
  skip: executable ? false : 'Optional FFmpeg not installed',
}, async t => {
  const { adapter, config, requests } = fixture(t)
  const bytes = execFileSync(executable, [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=250:d=1',
    '-f', 'lavfi', '-i', 'testsrc2=s=720x720:d=1', '-threads', '1',
    '-c:v', 'mpeg4', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { env: {}, timeout: 15000, maxBuffer: 8 * 1024 * 1024 })
  const media = { kind: 'video_note', bytes, duration: 1, mime: 'video/mp4' }
  await adapter.ask({ ...turn, media })
  assert.equal(requests[0].body.get('file').type, 'audio/wav')
  assert.equal(typeof requests[1].body.messages.at(-1).content, 'string')
  config.telegramRemote.videoFrames = true
  const result = await adapter.ask({ ...turn, media })
  assert.match(result.mediaNote, /2/)
  const images = requests[3].body.messages.at(-1).content.slice(1)
  assert.equal(images.length, 2)
  assert.notDeepEqual(images[0], images[1])
  for (const image of images) {
    assert.match(image.image_url.url, /^data:image\/jpeg;base64,/)
    assert.ok(image.image_url.url.length < 720000)
  }
  const pro = await adapter.ask({ ...turn, media, modelId: 'pro' })
  assert.match(pro.mediaNote, /только расшифровка/)
  assert.equal(typeof requests[5].body.messages.at(-1).content, 'string')
})
