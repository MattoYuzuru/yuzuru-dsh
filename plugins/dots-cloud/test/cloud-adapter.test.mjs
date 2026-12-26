import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'
import { extractAllowlistedSecrets } from '../scripts/sync-vault-to-cloud.mjs'

const channelId = randomUUID()
const turn = { channelId, botId: 'desk', modelId: 'chat', effort: 'low', text: 'Привет!' }
const audio = { kind: 'voice', mime: 'audio/ogg', bytes: Buffer.from('OggS-fake-audio'), duration: 7 }
const photo = { kind: 'photo', mime: 'image/jpeg', bytes: Buffer.from('fake-jpeg') }

async function fixture(t) {
  const calls = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-remote-test-'))
  const dbPath = path.join(dir, 'cloud.sqlite')
  const apiKey = randomUUID()
  const token = '123456789:' + randomUUID()
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const isSpeech = req.url === '/v1/audio/transcriptions'
    const content = isSpeech ? raw : JSON.parse(raw)
    calls.push({ path: req.url, body: content, auth: req.headers.authorization === `Bearer ${apiKey}`, type: req.headers['content-type'] })
    if (content.model === 'wait') return
    if (content.model === 'fail') return res.writeHead(500).end('private ' + apiKey)
    if (content.model === 'no-usage') return res.end(JSON.stringify({ choices: [{ message: { content: 'bad' } }] }))
    if (req.url.includes('generateContent')) {
      return res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ thought: true, text: 'internal' }, { text: 'Gemini' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 20 },
      }))
    }
    res.end(JSON.stringify(isSpeech
      ? { text: 'Расшифровка ' + apiKey, usage: { input_tokens: 80, output_tokens: 20 } }
      : { choices: [{ message: { content: 'Ответ ' + token } }], usage: { prompt_tokens: 40, completion_tokens: 10 } }))
  })
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`
  const route = { vaultKey: 'openai_api_key', baseUrl, tier: 'subscription', protocol: 'openai', telegramOnly: true }
  const paid = { ...route, tier: 'cash', costPer1kIn: 0.1, costPer1kOut: 0.2 }
  const config = {
    telegramRemote: {
      enabled: true, ownerId: '110', routeIds: ['chat', 'paid', 'fail', 'wait', 'no-usage', 'gemini'],
      bots: [{ id: 'desk', title: 'Работа', prompt: 'Тест.' }, { id: 'quiet', paused: true }, { id: 'other' }],
      transcriptionRouteId: 'speech',
    },
    llm: {
      allowCashFallback: true, dailyCashBudgetUsd: 2,
      routes: [
        { ...route, id: 'chat', model: 'text', vision: true, efforts: ['low', 'high', 'unsupported'] },
        { ...route, id: 'unused', model: 'other' },
        { ...route, id: 'wait', model: 'wait' },
        { ...route, id: 'fail', model: 'fail' },
        { ...paid, id: 'paid', model: 'paid' },
        { ...paid, id: 'speech', task: 'transcription', model: 'speech', reserveUsd: 0.3 },
        { ...paid, id: 'no-usage', model: 'no-usage' },
        { ...paid, id: 'gemini', protocol: 'gemini', vision: true, model: 'photo' },
      ],
    },
  }
  let app
  function open() {
    const vault = new VaultBroker()
    vault.setSecret('openai_api_key', apiKey)
    vault.setSecret('telegram_bot_token', token)
    app = createDotsCloudServer({ config, vault, dbPath })
    return { app, adapter: createCloudAdapter({ ...app, config }) }
  }
  t.after(async () => {
    if (app) await app.close()
    provider.closeAllConnections()
    await new Promise(resolve => provider.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { ...open(), config, calls, open, apiKey, token }
}

test('Remote chat pins the selected model and effort, protects secrets, scopes context and survives restart', async t => {
  const { app, adapter, calls, open, apiKey, token } = await fixture(t)
  const info = await adapter.describe({ botId: 'bad', effort: 'unsupported', modelId: 'unused' })
  assert.equal(info.botId, 'desk')
  assert.equal(info.modelId, 'chat')
  assert.equal(info.effort, 'low')
  assert.deepEqual(info.models[0].efforts, ['low', 'high'])
  assert.deepEqual(app.llmClient.selectRoutes(), [])
  const { text } = await adapter.ask({ ...turn, text: 'Привет ' + apiKey, effort: 'high' })
  assert.equal(text, 'Ответ [REDACTED]')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.model, 'text')
  assert.ok(calls[0].auth)
  assert.equal(calls[0].body.reasoning_effort, 'high')
  assert.equal(calls[0].body.messages[0].content, 'Тест.')
  assert.equal(calls[0].body.messages[1].content, 'Привет [REDACTED]')
  assert.ok(!JSON.stringify(app.store.db.prepare('SELECT * FROM kv_state').all()).includes(token))
  await app.close()
  const next = open()
  assert.equal((await next.adapter.history(turn)).length, 2)
  assert.deepEqual(await next.adapter.history({ ...turn, channelId: randomUUID() }), [])
  assert.deepEqual(await next.adapter.history({ ...turn, botId: 'other' }), [])
  await next.adapter.ask(turn)
  assert.equal(calls[1].body.messages.length, 4)
  assert.equal(calls[1].body.messages[2].content, text)
  next.app.store.recordTombstone({ entityId: 'desk', entityType: 'bot' })
  await assert.rejects(next.adapter.ask(turn), { code: 'unavailable' })
  assert.equal(next.app.store.db.prepare("SELECT count(*) AS n FROM kv_state WHERE key LIKE 'telegram_history:%'").get().n, 0)
})

test('Remote media only forwards files to opted-in endpoints, stores text, and bills audio and Gemini thoughts', async t => {
  const { app, adapter, calls } = await fixture(t)
  const result = await adapter.ask({ ...turn, text: '', media: audio })
  assert.equal(result.transcript, 'Расшифровка [REDACTED]')
  assert.equal(calls[0].path, '/v1/audio/transcriptions')
  assert.match(calls[0].type, /^multipart\/form-data; boundary=/)
  assert.match(calls[0].body, /filename="voice.ogg"/)
  assert.match(calls[0].body, /OggS-fake-audio/)
  assert.equal(calls[1].body.messages.at(-1).content, result.transcript)
  assert.equal(app.llmClient.spentCashTodayUsd, 0.012)
  await adapter.ask({ ...turn, media: { ...audio, kind: 'video_note', mime: 'video/mp4', bytes: Buffer.from('test-video') } })
  assert.match(calls[2].body, /filename="video.mp4"/)
  await adapter.ask({ ...turn, media: photo })
  const image = calls[4].body.messages.at(-1).content
  assert.equal(image[0].text, turn.text)
  assert.equal(image[1].image_url.url, 'data:image/jpeg;base64,' + photo.bytes.toString('base64'))
  const gemini = await adapter.ask({ ...turn, modelId: 'gemini', effort: '', media: photo })
  assert.equal(gemini.text, 'Gemini')
  assert.equal(calls[5].body.contents.at(-1).parts.at(-1).inlineData.data, photo.bytes.toString('base64'))
  assert.ok(Math.abs(app.llmClient.spentCashTodayUsd - 0.033) < 1e-8)
  const saved = JSON.stringify(app.store.db.prepare('SELECT * FROM kv_state').all())
  assert.ok(!saved.includes('fake-audio') && !saved.includes('test-video') && !saved.includes(photo.bytes.toString('base64')))
  await assert.rejects(adapter.ask({ ...turn, modelId: 'paid', effort: '', media: photo }), { code: 'vision' })
  await assert.rejects(adapter.ask({ ...turn, media: { ...audio, duration: 181 } }), { code: 'media' })
  assert.equal(calls.length, 6)
})

test('Budget survives restart and failures never silently switch models or leak provider text', async t => {
  const { app, adapter, open, calls } = await fixture(t)
  const paid = { ...turn, modelId: 'paid', effort: '' }
  await assert.rejects(adapter.ask({ ...paid, modelId: 'fail' }), { code: 'unavailable', message: 'unavailable' })
  assert.equal(calls.length, 1)
  await adapter.ask(paid)
  assert.equal(app.llmClient.spentCashTodayUsd, 0.006)
  await app.close()
  const next = open()
  assert.equal(next.app.llmClient.spentCashTodayUsd, 0.006)
  await assert.rejects(next.adapter.ask({ ...paid, modelId: 'no-usage' }), { code: 'budget' })
  await assert.rejects(next.adapter.ask(paid), { code: 'budget' })
  await assert.rejects(next.adapter.ask({ ...turn, media: audio }), { code: 'budget' })
  assert.equal(calls.length, 3)
})

test('Cloud stop and cancellation abort live provider requests and suppress stale context', async t => {
  const { app, adapter, calls } = await fixture(t)
  const waiting = { ...turn, modelId: 'wait', effort: '', requestId: randomUUID() }
  const waitForCall = async count => {
    for (let i = 0; i < 100 && calls.length < count; ++i) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(calls.length, count)
  }
  await assert.rejects(adapter.ask({ ...turn, botId: 'quiet' }), { code: 'paused' })
  const cancelled = assert.rejects(adapter.ask(waiting), { name: 'AbortError' })
  await waitForCall(1)
  await adapter.cancel(waiting)
  await cancelled
  const stopped = assert.rejects(adapter.ask(waiting), { code: 'paused' })
  await waitForCall(2)
  app.runner.atc.stopAll()
  await stopped
  await assert.rejects(adapter.ask(turn), { code: 'paused' })
  app.runner.atc.resumeAll()
  assert.deepEqual(await adapter.history(turn), [])
  app.store.upsertBot({ id: 'desk', enabled: false })
  await assert.rejects(adapter.ask(turn), { code: 'paused' })
  app.store.upsertBot({ id: 'desk', locality: 'LocalBound' })
  await assert.rejects(adapter.ask(turn), { code: 'unavailable' })
  assert.equal(calls.length, 2)
})

test('The sealed Telegram bot key requires explicit vault sync opt-in and a numeric owner', async t => {
  const { app, token, config } = await fixture(t)
  const secrets = { telegram_bot_token: token }
  assert.equal(extractAllowlistedSecrets(secrets).allowed.telegram_bot_token, undefined)
  assert.ok(extractAllowlistedSecrets(secrets, { includeTelegramBot: true }).allowed.telegram_bot_token === token)
  const auth = randomUUID()
  app.vault.setSecret('dsh_dots_auth_token', auth)
  config.telegramRemote.ownerId = '@name'
  const { port } = await app.listen()
  const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { authorization: `Bearer ${auth}` } })
  const result = await status.json()
  assert.equal(result.telegramRemote.error, 'owner_id_required')
  assert.ok(!JSON.stringify(result).includes(token))
  assert.equal(app.telegramRemote, null)
  assert.equal(app.telegramClient, null)
})
