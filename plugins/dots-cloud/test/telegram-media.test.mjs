import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { parseConfigYaml } from '../src/config.js'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'
import { TelegramRemote } from '../src/remote-shared/telegram.js'
import { commands } from '../src/remote-shared/panels.js'

const owner = { id: 91505019, is_bot: false }
const me = { id: 91006009, is_bot: true, username: 'test_media_dot' }
const media = {
  video_note: ['video_notes/circle.mp4', Buffer.from('0000ftypmp4-recording')],
  photo: ['photos/large.jpg', Buffer.from([255, 216, 255, 224, 1, 2, 3, 255, 217])],
  voice: ['voice/recording.oga', Buffer.from('OggS-OpusHead-recording')],
}

async function fixture(t, kind, partial, { adapter, duration = 3 } = {}) {
  const token = me.id + ':' + randomUUID()
  const [path, data] = media[kind]
  const calls = [], cards = [], updates = []
  const file = { file_id: 'synthetic_media', duration, ...(kind !== 'voice' && { file_size: data.length }) }
  const now = Date.now()
  const msg = { date: Math.floor(now / 1000), message_id: 7, from: owner,
    chat: { type: 'private', id: owner.id }, [kind]: kind === 'photo' ? [file] : file }
  let saved, downloads = 0, remote, offset
  const options = {
    token, ownerId: owner.id, mode: 'cloud', nowFn: () => now,
    state: { read: () => saved, write: next => { saved = structuredClone(next) } },
    adapter: adapter ?? {
      describe: () => ({ bots: [], models: [], botId: 'dot', modelId: 'example' }),
      ask: ({ media }) => { calls.push(media.bytes); return { text: 'Обработано' } },
    },
    fetchImpl: async (target, init) => {
      const ok = result => Response.json({ ok: true, result })
      if (target.endsWith('/' + path)) {
        downloads++
        return new Response(downloads <= partial ? data.subarray(0, 8) : data)
      }
      const body = JSON.parse(init.body)
      switch (target.split('/').at(-1)) {
        case 'getMe': return ok(me)
        case 'getWebhookInfo': return ok({ url: '' })
        case 'getMyCommands': return ok(commands('cloud'))
        case 'getUpdates':
          offset = body.offset
          return ok(updates.filter(update => update.update_id >= body.offset))
        case 'getFile': return ok({ file_path: path, ...(kind !== 'photo' && { file_size: data.length }) })
        case 'answerCallbackQuery': return ok(true)
        case 'sendMessage':
        case 'editMessageText':
          cards.push(body)
          return ok({ message_id: body.message_id || 55 })
        default: throw new Error('test transport')
      }
    },
  }
  async function waitFor(done) {
    for (let i = 0; i < 300; i++) {
      if (done()) return
      await sleep(12)
    }
    assert.fail('Timed out waiting for the synthetic Telegram bot')
  }
  async function open(update) {
    await remote?.dispose()
    offset = 0
    updates.push(update)
    remote = new TelegramRemote(options)
    await remote.start()
    await waitFor(() => offset > update.update_id && !remote.status().running)
  }
  t.after(() => remote?.dispose())
  updates.push({ update_id: 1, message: msg })
  await open({ update_id: 1, message: msg })
  const firstTry = { calls: calls.length, downloads, card: cards.at(-1) }
  if (partial > 1) {
    const retry = firstTry.card.reply_markup.inline_keyboard.flat().find(b => b.text === 'Повторить')
    assert.ok(retry)
    const callback = { id: 'retry', data: retry.callback_data, from: owner,
      message: { message_id: firstTry.card.message_id, from: me, chat: msg.chat } }
    updates.push({ update_id: 2, callback_query: callback }, { update_id: 3, callback_query: callback })
    await waitFor(() => offset > 3 && !remote.status().running)
  }
  await open({ update_id: 4, message: msg })
  assert.doesNotMatch(JSON.stringify(saved), /synthetic_media|Обработано/)
  return { calls, cards, downloads, data, firstTry }
}

for (const kind of Object.keys(media)) test('Short ' + kind + ' download is retried before inference and duplicate updates stay inert', async t => {
  const f = await fixture(t, kind, 1)
  assert.equal(f.downloads, 2)
  assert.deepEqual(f.calls, [f.data])
  assert.match(f.cards.at(-1).text, /Обработано/)
  assert.equal(f.cards.at(-1).message_id, 55)
})

test('Two truncated video notes never reach transcription. The owner can retry manually', async t => {
  const f = await fixture(t, 'video_note', 2)
  assert.equal(f.firstTry.calls, 0)
  assert.equal(f.firstTry.downloads, 2)
  assert.match(f.firstTry.card.text, /загрузить файл из Telegram. Модель не вызывалась/)
  assert.equal(f.downloads, 3)
  assert.deepEqual(f.calls, [f.data])
})

test('DeepSeek ASR without a decoder explains missing video and long voice support before spending', async t => {
  const config = parseConfigYaml(readFileSync(new URL('../config/telegram-deepseek.example.yaml', import.meta.url), 'utf8'))
  Object.assign(config.telegramRemote, { enabled: true, ownerId: String(owner.id), transcriptionRouteId: 'speech' })
  config.llm.allowCashFallback = true
  const missingDecoder = join(tmpdir(), randomUUID(), 'ffmpeg')
  config.llm.routes.find(r => r.id === 'speech').ffmpegPath = missingDecoder
  const vault = new VaultBroker()
  vault.setSecret('deepseek_api_key', randomUUID())
  const app = createDotsCloudServer({ config, vault })
  t.after(() => app.close())
  const adapter = createCloudAdapter({ ...app, config })
  const requests = []
  app.llmClient.fetchFn = async (target, options) => {
    requests.push(target.split('/').at(-1))
    if (target.endsWith('/asr')) {
      assert.equal(options.body.get('file').type, 'audio/ogg')
      return Response.json({ text: 'Вопрос', duration_ms: 1000 })
    }
    return Response.json({ choices: [{ message: { content: 'Короткий ответ' } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 } })
  }
  for (const [kind, duration] of [['video_note', 4], ['voice', 121]]) {
    const { card } = (await fixture(t, kind, 0, { adapter, duration })).firstTry
    assert.match(card.text, /FFmpeg/)
    assert.ok(!card.text.includes(missingDecoder))
    assert.doesNotMatch(card.text, /может снова израсходовать/)
    assert.equal(app.llmClient.spentCashTodayUsd, 0)
    assert.deepEqual(requests, [])
  }
  const { card } = (await fixture(t, 'voice', 0, { adapter })).firstTry
  assert.match(card.text, /Короткий ответ/)
  assert.deepEqual(requests, ['asr', 'completions'])
})
