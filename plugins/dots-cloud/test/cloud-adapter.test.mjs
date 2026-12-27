import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { parseConfigYaml } from '../src/config.js'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'
import { extractAllowlistedSecrets } from '../scripts/sync-vault-to-cloud.mjs'

const channelId = randomUUID()
const turn = { channelId, botId: 'desk', modelId: 'chat', effort: 'low', text: 'Привет!' }
const audio = { kind: 'voice', mime: 'audio/ogg', bytes: Buffer.from('OggS-fake-audio'), duration: 7 }
const photo = { kind: 'photo', mime: 'image/jpeg', bytes: Buffer.from('fake-jpeg') }

async function fixture(t, { speechText } = {}) {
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
      ? { text: speechText ?? 'Расшифровка ' + apiKey, usage: { input_tokens: 80, output_tokens: 20 } }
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
  function open(telegramRemoteOverrides) {
    const vault = new VaultBroker()
    vault.setSecret('openai_api_key', apiKey)
    vault.setSecret('telegram_bot_token', token)
    app = createDotsCloudServer({ config, vault, dbPath, telegramRemoteOverrides })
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
  const stale = await adapter.describe({ botId: 'bad', modelId: 'unused' })
  assert.equal(stale.botId, '')
  assert.equal(stale.modelId, '')
  const info = await adapter.describe({ effort: 'unsupported' })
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
  const note = await adapter.ask({ ...turn, media: { ...audio, kind: 'video_note', mime: 'video/mp4', bytes: Buffer.from('test-video') } })
  assert.match(note.mediaNote, /Анализ кадров выключен/)
  assert.equal(typeof calls[3].body.messages.at(-1).content, 'string')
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
  const { app: initial, token, config, open } = await fixture(t)
  await initial.close()
  const events = []
  const { app } = open({ onDelivery(row) { events.push(row); throw new Error('test observer failure') } })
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
  assert.deepEqual(events, [{
    stage: 'start', outcome: 'stopped', code: 'owner_id_required', ms: events[0].ms, attempt: 1,
  }])
  assert.ok(Number.isSafeInteger(events[0].ms) && events[0].ms >= 0)
  assert.ok(!JSON.stringify(result).includes(token))
  assert.equal(app.telegramRemote, null)
  assert.equal(app.telegramClient, null)
})

test('Laptop off: cloud server, Telegram polling, menu, speech and chat, restart and durable revocation', { timeout: 10000 }, async t => {
  const { app, open, calls, token, config } = await fixture(t, { speechText: 'Расшифровка проверки' })
  await app.close()
  const owner = { id: 110, is_bot: false }
  const me = { id: 123456789, is_bot: true, username: 'test_cloud_bot' }
  const chat = { type: 'private', id: owner.id }
  const updates = []
  const sent = []
  const offsets = []
  let menu = []
  let requests = 0
  let seq = 0
  function message(fields, from = owner) {
    const id = ++seq
    updates.push({ update_id: id, message: {
      date: Math.floor(Date.now() / 1000), message_id: id, from, chat: { ...chat, id: from.id }, ...fields,
    } })
  }
  async function until(fn) {
    for (let i = 0; i < 250; i++) {
      if (fn()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('Timed out waiting for the loopback bot')
  }
  const telegram = http.createServer(async (req, res) => {
    requests++
    // Strip the Bot API URL prefix in fetchImpl. The fake server never receives a token.
    if (req.url === '/voice.oga') return res.end('OggS-voice-content')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    let result = true
    switch (req.url) {
      case '/getMe': result = me; break
      case '/getWebhookInfo': result = { url: '' }; break
      case '/getMyCommands': result = menu; break
      case '/setMyCommands': menu = body.commands; break
      case '/deleteMyCommands': menu = []; break
      case '/getUpdates':
        offsets.push(body.offset)
        result = updates.filter(u => u.update_id >= body.offset)
        break
      case '/getFile': result = { file_path: 'voice/voice.oga' }; break
      case '/sendMessage':
      case '/editMessageText':
        result = { ...body, message_id: body.message_id || sent.length + 200 }
        sent.push(result)
        break
    }
    res.end(JSON.stringify({ ok: true, result }))
  })
  await new Promise(resolve => telegram.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    telegram.closeAllConnections()
    telegram.close()
  })
  const overrides = {
    claimDelayMs: 1,
    fetchImpl: (url, opts) => {
      const target = new URL(url)
      assert.ok(target.origin === 'https://api.telegram.org' && target.pathname.includes('/bot' + token + '/'))
      return fetch(`http://127.0.0.1:${telegram.address().port}/${target.pathname.split('/').at(-1)}`, opts)
    },
  }
  const first = open(overrides).app
  await first.listen()
  await until(() => first.telegramRemote?.status().connected && offsets.length)
  assert.equal(first.telegramClient, null)
  assert.equal(first.bridgeHub.getNodeSnapshot().length, 0)
  assert.ok(menu.some(row => row.command === 'model'))
  const secondVault = new VaultBroker()
  secondVault.setSecret('telegram_bot_token', token)
  let duplicateCalls = 0
  const duplicateEvents = []
  const duplicate = createDotsCloudServer({
    config, vault: secondVault, dbPath: first.store.dbPath,
    telegramRemoteOverrides: {
      fetchImpl: async () => { duplicateCalls++; throw new Error('duplicate') },
      onDelivery: row => duplicateEvents.push(row),
    },
  })
  try {
    await duplicate.listen()
    assert.equal(duplicate.telegramRemote, null)
    assert.equal(duplicateCalls, 0)
    assert.deepEqual(duplicateEvents, [{
      stage: 'start', outcome: 'stopped', code: 'conflict', ms: duplicateEvents[0].ms, attempt: 1,
    }])
  } finally { await duplicate.close() }
  message({ text: 'not the owner' }, { ...owner, id: 999 })
  message({ text: '/effort high' })
  message({ voice: { file_id: 'voice', duration: 4 } })
  await until(() => sent.some(m => m.text.includes('Расшифровка')) && !first.telegramRemote.status().running)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.reasoning_effort, 'high')
  assert.ok(!JSON.stringify(sent).includes(token))
  assert.ok(sent.every(m => String(m.chat_id) === String(owner.id)))
  await first.close()
  const previous = offsets.length
  const next = open(overrides).app
  await next.listen()
  await until(() => offsets.length > previous)
  assert.equal(offsets[previous], seq + 1)
  assert.equal(next.telegramRemote.status().effort, 'high')
  message({ text: 'А дальше?' })
  await until(() => calls.length >= 3 && !next.telegramRemote.status().running)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].body.messages[1].content, 'Расшифровка проверки')
  await next.close()
  config.telegramRemote.routeIds = ['paid']
  const recovered = open(overrides).app
  await recovered.listen()
  message({ text: 'Do not silently forward this' })
  await until(() => sent.at(-1)?.text.includes('/model'))
  assert.equal(calls.length, 3)
  message({ text: '/model paid' })
  await until(() => recovered.telegramRemote.status().modelId === 'paid')
  message({ text: 'Explicitly approved for paid' })
  await until(() => calls.length >= 4 && !recovered.telegramRemote.status().running)
  assert.equal(calls[3].body.model, 'paid')
  assert.ok(!JSON.stringify(calls).includes('Do not silently forward this'))
  message({ text: '/disconnect' })
  await until(() => sent.at(-1)?.text.includes('Отключить Telegram?'))
  const card = sent.at(-1)
  const button = card.reply_markup.inline_keyboard.flat().find(b => b.text === 'Отключить')
  updates.push({ update_id: ++seq, callback_query: {
    id: 'disconnect', from: owner, data: button.callback_data,
    message: { from: me, chat, message_id: card.message_id },
  } })
  await until(() => !menu.length && recovered.telegramRemote.status().error === 'revoked')
  await recovered.close()
  const count = requests
  const revoked = open(overrides).app
  await revoked.listen()
  assert.equal(revoked.telegramRemote.status().enabled, false)
  assert.equal(revoked.telegramRemote.status().error, 'revoked')
  assert.equal(requests, count)
})

test('Reject unsafe or ambiguous routes before I/O, including a bot token as a fallback model key', async t => {
  const { app, adapter, calls } = await fixture(t)
  const client = app.llmClient
  const route = client.routes[0]
  for (const override of [
    { baseUrl: 'https://api.openai.com/v1' }, { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    { baseUrl: 'http://example.invalid/v1' }, { baseUrl: 'https://example.invalid/?access=private' },
    { vaultKey: 'telegram_bot_token' }, { fallbackVaultKeys: ['telegram_bot_token'] },
    { tier: 'cash', costPer1kIn: 0, costPer1kOut: 0 },
  ]) {
    client.routes = [{ ...route, ...override }]
    assert.equal((await adapter.describe()).models.length, 0)
  }
  client.routes = [route, route]
  assert.equal((await adapter.describe()).models.length, 0)
  client.routes = [{ ...route, telegramOnly: false, vaultKey: 'missing', fallbackVaultKeys: ['vault://telegram_bot_token'] }]
  assert.deepEqual(client.selectRoutes(), [])
  assert.equal(calls.length, 0)
})

test('Queued cancellation is immediate and makes no late request behind another job', { timeout: 2000 }, async t => {
  const { app, calls, adapter } = await fixture(t)
  const blocker = Promise.withResolvers()
  app.llmClient._completionChain = blocker.promise
  const controller = new AbortController()
  const pending = assert.rejects(adapter.ask({ ...turn, signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await pending
  blocker.resolve()
  await app.llmClient._completionChain
  assert.deepEqual(calls, [])
  assert.deepEqual(await adapter.history(turn), [])
})

test('Missing cash reserve blocks a request and ambiguous paid failure retains the reservation across restarts', async t => {
  const { app, adapter, calls, open } = await fixture(t)
  app.llmClient.dailyCashBudgetUsd = 0.0001
  const paid = { ...turn, modelId: 'paid', effort: '' }
  await assert.rejects(adapter.ask(paid), { code: 'budget' })
  assert.equal(calls.length, 0)
  app.llmClient.dailyCashBudgetUsd = 2
  app.llmClient.routes.find(r => r.id === 'paid').model = 'fail'
  await assert.rejects(adapter.ask(paid), { code: 'unavailable' })
  const reserve = app.llmClient.spentCashTodayUsd
  assert.ok(reserve > 0)
  await app.close()
  assert.equal(open().app.llmClient.spentCashTodayUsd, reserve)
  assert.equal(calls.length, 1)
})

test('Documented Telegram YAML is valid after substituting owner, model and numeric pricing', () => {
  const doc = fs.readFileSync(new URL('../docs/telegram-remote.ru.md', import.meta.url), 'utf8')
  const blocks = [...doc.matchAll(/```yaml\n([\s\S]*?)\n```/g)]
    .map(match => match[1].replace('<ваш числовой ID>', '110').replace('<ID модели>', 'test-model')
      .replace(/<цена (?:входа|выхода)>/g, '0.001').replace('<резерв на запись>', '0.2'))
  const routes = blocks.slice(1).join('\n').replace(/^/gm, '    ')
  const config = parseConfigYaml(blocks[0] + '\n  transcriptionRouteId: "speech"\nllm:\n  routes:\n' + routes)
  assert.equal(config.telegramRemote.ownerId, '110')
  assert.equal(config.telegramRemote.bots.length, 2)
  assert.deepEqual(config.telegramRemote.routeIds, [config.llm.routes[0].id])
  assert.equal(config.telegramRemote.transcriptionRouteId, config.llm.routes[1].id)
  assert.equal(config.llm.routes[1].reserveUsd, 0.2)
  assert.equal(config.llm.routes[0].vision, true)
})

test('Late provider success is discarded after deadline without blocking the next turn or refunding ambiguous usage', { timeout: 3000 }, async t => {
  const { app, adapter } = await fixture(t)
  const late = Promise.withResolvers()
  let signal
  app.llmClient.timeoutMs = 20
  app.llmClient.fetchFn = async (url, opts) => { signal = opts.signal; return late.promise }
  const paid = { ...turn, modelId: 'paid', effort: '' }
  await assert.rejects(adapter.ask(paid), { code: 'timeout' })
  assert.ok(signal.aborted)
  const spent = app.llmClient.spentCashTodayUsd
  assert.ok(spent > 0)
  assert.deepEqual(await adapter.history(turn), [])
  app.llmClient.timeoutMs = 5000
  const reply = text => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: text } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  })
  app.llmClient.fetchFn = async () => reply('Новый ответ')
  assert.equal((await adapter.ask(turn)).text, 'Новый ответ')
  late.resolve(reply('Поздний ответ'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.llmClient.spentCashTodayUsd, spent)
  assert.deepEqual((await adapter.history(turn)).map(m => m.text), [turn.text, 'Новый ответ'])
})

test('Filtered, interrupted and truncated provider responses are billed but excluded from chat and history', async t => {
  const { app, adapter } = await fixture(t)
  for (const [modelId, reasons] of [['paid', ['content_filter', 'length', null, 'aborted', 'tool_calls']], ['gemini', ['MAX_TOKENS', 'SAFETY']]]) {
    for (const reason of reasons) {
      app.llmClient.fetchFn = async () => Response.json(modelId === 'gemini'
        ? { candidates: [{ finishReason: reason, content: { parts: [{ text: 'Часть ответа' }] } }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4 } }
        : { choices: [{ finish_reason: reason, message: { content: 'Часть ответа' } }],
          usage: { prompt_tokens: 20, completion_tokens: 4 } })
      const before = app.llmClient.spentCashTodayUsd
      await assert.rejects(adapter.ask({ ...turn, modelId, effort: '' }), { code: 'incomplete' })
      assert.ok(app.llmClient.spentCashTodayUsd > before)
      assert.deepEqual(await adapter.history(turn), [])
    }
  }
})

test('Telegram storage and provider follow-ups preserve valid Unicode at the UTF-16 boundary', async t => {
  const { app, adapter } = await fixture(t)
  const prefix = 'я'.repeat(2047)
  const text = prefix + '💬'
  const sent = []
  app.llmClient.fetchFn = async (url, opts) => {
    sent.push(JSON.parse(opts.body).messages)
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] })
  }
  assert.equal((await adapter.ask({ ...turn, text })).text, text)
  assert.deepEqual((await adapter.history(turn)).map(m => m.text), [prefix, prefix])
  await adapter.ask(turn)
  assert.deepEqual(sent[1].slice(1, 3).map(m => m.content), [prefix, prefix])
})

test('One-turn privacy skips history reads or just storage as requested, including after a cold restart', async t => {
  const { app, adapter, calls, open } = await fixture(t)
  const prior = 'previous-turn'
  await adapter.ask({ ...turn, text: prior })
  const before = await adapter.history(turn)
  const get = app.store.getKv.bind(app.store)
  let reads = 0
  app.store.getKv = (id, ...args) => {
    if (id.startsWith('telegram_history:')) reads++
    return get(id, ...args)
  }
  for (const phrase of ['не используй память', 'БЕЗ  ПАМЯТИ', 'Off the record', 'do not use memory',
    'without using my saved memories', 'не читайте историю переписки', 'do not consult chat history',
    'a'.repeat(17000) + ' без памяти']) {
    const reply = await adapter.ask({ ...turn, text: 'excluded-value · ' + phrase })
    assert.equal(reply.saved, false)
    assert.match(reply.mediaNote, /Без памяти/)
    assert.equal(calls.at(-1).body.messages.length, 2)
    assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /previous-turn/)
  }
  assert.equal(reads, 0)
  for (const phrase of ['Не запоминай', 'Don’t save', 'do not remember']) {
    const reply = await adapter.ask({ ...turn, text: 'excluded-value · ' + phrase })
    assert.equal(reply.saved, false)
    assert.match(reply.mediaNote, /не сохранил/)
    assert.match(JSON.stringify(calls.at(-1).body), /previous-turn/)
  }
  assert.deepEqual(await adapter.history(turn), before)
  assert.doesNotMatch(JSON.stringify(app.store.db.prepare('SELECT * FROM kv_state').all()), /excluded-value/)
  await app.close()
  const restarted = open()
  assert.deepEqual(await restarted.adapter.history(turn), before)
  await restarted.adapter.ask(turn)
  assert.match(JSON.stringify(calls.at(-1).body), /previous-turn/)
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /excluded-value/)
})

test('A spoken opt-out beyond the transcript excerpt still protects the whole turn', async t => {
  const speechText = 'Скрытый вопрос ' + 'x'.repeat(12000) + ' Не используй память'
  const { adapter, calls } = await fixture(t, { speechText })
  await adapter.ask({ ...turn, text: 'prior-marker' })
  const before = await adapter.history(turn)
  const reply = await adapter.ask({ ...turn, text: '', media: audio })
  assert.equal(reply.saved, false)
  assert.match(reply.mediaNote, /Без памяти/)
  assert.match(reply.transcript, /Скрытый вопрос/)
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /prior-marker/)
  assert.deepEqual(await adapter.history(turn), before)
})

test('Starting over binds the selected bot, channel, route, effort and exact 16-message window across model changes', async t => {
  const { adapter, app, calls, open } = await fixture(t)
  const other = { ...turn, botId: 'other', text: 'Другой собеседник' }
  const pair = { ...turn, channelId: randomUUID(), text: 'Другое подключение' }
  const paid = { ...turn, modelId: 'paid', effort: '', text: 'На другой модели' }
  await adapter.ask(other)
  await adapter.ask(pair)
  for (let i = 0; i < 8; i++) await adapter.ask(turn)
  const initial = adapter.newChat(turn)
  assert.equal(initial.count, 16)
  assert.equal(initial.plan, false)
  assert.doesNotMatch(JSON.stringify(initial), /Привет|собеседник/)
  for (const otherScope of [other, pair, paid, { ...turn, effort: 'high' }]) {
    assert.throws(() => adapter.newChat(otherScope, initial.stamp), { code: 'choice' })
  }
  await adapter.ask(turn)
  assert.equal(adapter.newChat(turn).count, 16)
  assert.throws(() => adapter.newChat(turn, initial.stamp), { code: 'choice' })
  const changedModel = adapter.newChat(paid)
  const amount = calls.length
  assert.deepEqual(adapter.newChat(paid, changedModel.stamp), { cleared: true, count: 16 })
  assert.equal(calls.length, amount)
  assert.throws(() => adapter.newChat(paid, changedModel.stamp), { code: 'choice' })
  assert.deepEqual(await adapter.history(turn), [])
  assert.deepEqual(await adapter.carryHistory(turn), [])
  await app.close()
  const restarted = open()
  assert.deepEqual(await restarted.adapter.history(turn), [])
  assert.equal((await restarted.adapter.history(other))[0].text, other.text)
  assert.equal((await restarted.adapter.history(pair))[0].text, pair.text)
  await restarted.adapter.ask({ ...turn, text: 'Начало' })
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /Привет|собеседник|подключение/)
})
