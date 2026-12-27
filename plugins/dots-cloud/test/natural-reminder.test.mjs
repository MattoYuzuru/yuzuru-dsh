import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'
import { hasReminder, parseNaturalReminder, privateReminder, reminderIntent } from '../src/natural-reminder.js'
import { nextDaily } from '../src/reminder-time.js'
import { commands } from '../src/remote-shared/panels.js'

const now = Date.UTC(2026, 11, 31, 12, 0, 15)
const zone = 'Europe/Moscow'
const parse = (input, at = now, tz = zone) => parseNaturalReminder(reminderIntent(input), tz, at)
const example = 'Напомни мне через десять минут перезвонить Саше.'
const daily = 'Напомни мне каждый день в девять утра делать зарядку.'

test('Text and speech share one closed grammar. The note stays separate from the time', () => {
  for (const [phrase, minutes] of [
    ['минуту', 1], ['одну минуту', 1], ['две минуты', 2], ['десять минут', 10],
    ['15 мин.', 15], ['25м', 25], ['двадцать три минуты', 23], ['полчаса', 30], ['час', 60],
    ['полтора часа', 90], ['час и пятнадцать минут', 75], ['2 часа 5 минут', 125],
    ['три дня', 4320], ['день', 1440],
  ]) {
    const input = 'Пожалуйста, НАПО́МНИ мне, через ' + phrase + ', позвонить Саше.'
    const draft = parse(input)
    assert.equal(draft?.due, now + minutes * 60_000, input)
    assert.equal(draft.text, 'позвонить Саше.')
    assert.ok(!draft.delay)
  }
  for (const phrase of ['завтра, в девять тридцать', 'завтра в 9.30', 'Завтра в 9:30', 'завтра в 9 часов 30 минут']) {
    assert.equal(parse('Напомни мне, пожалуйста, ' + phrase + ' — встретить гостей')?.due, Date.UTC(2027, 0, 1, 6, 30))
  }
  assert.equal(parse('Напомни сегодня в шесть вечера купить молоко')?.due, Date.UTC(2026, 11, 31, 15))
  assert.equal(parse('Напомни завтра в 9 вечером перезвонить')?.due, Date.UTC(2027, 0, 1, 18))
  assert.equal(parse('Напомни сходить в аптеку завтра в 9 утра')?.text, 'сходить в аптеку')
  assert.equal(parse('Напомни, завтра в девять ноль пять забрать документы')?.due, Date.UTC(2027, 0, 1, 6, 5))
  assert.equal(parse('Напомни забрать документы завтра в 09:00')?.text, 'забрать документы')
  assert.equal(parse('Напомни мне позвонить через десять минут.')?.due, now + 600_000)
  assert.equal(parse(daily)?.kind, 'daily')
  assert.equal(parse('Напомни ежедневно в 08:15 проверить почту')?.at, 495)
  assert.equal(parse('Please remind me in an hour and ten minutes to call Alex.')?.text, 'call Alex.')
  assert.equal(parse('Remind me to call Alex in twenty five minutes.')?.due, now + 1500_000)
  assert.equal(parse('Remind me every day at 9 pm to stretch.')?.at, 1260)
  assert.equal(parse('Remind me tomorrow at 9 am to call Alex')?.due, Date.UTC(2027, 0, 1, 6))
  assert.equal(parse('Remind me tomorrow at 9:30pm to call Alex')?.due, Date.UTC(2027, 0, 1, 18, 30))
})

test('Ambiguous times, past deadlines, nonexistent local dates, and competing schedules are not guessed', () => {
  for (const phrase of ['сегодня в 14:59', 'завтра в 25:00', 'завтра в 9:78', 'в 25 часов', 'через 0 минут',
    'через 366 дней', 'через 1.5 часа', 'через 5-10 минут', 'через пять или шесть минут',
    'завтра в девять или десять', 'завтра в 9 по Москве', 'завтра в 9 минут',
    'сегодня в 18:00 и в 21:00', 'через 10 минут завтра', 'через пять минут через час',
    'в 11:00, а лучше в 12', 'завтра в 9 ноль', 'каждый день в 9:30 по будням',
    'ежедневно в 15:00 кроме выходных', 'в три с половиной', 'завтра в 10 по Екатеринбургу',
    'вчера', 'через пару минут', 'через час и', 'завтра утром', 'позже', 'послезавтра', '']) {
    const input = 'Напомни мне ' + phrase + ' позвонить'
    assert.ok(hasReminder(input), input)
    assert.equal(parse(input), undefined, input)
  }
  assert.equal(parse('Напомни мне через десять минут.'), undefined)
  const ny = 'America/New_York'
  const spring = Date.UTC(2026, 2, 7, 8)
  const fall = Date.UTC(2026, 9, 31, 8)
  assert.equal(parse('Напомни завтра в 02:30 выпить чай', spring, ny), undefined)
  const first = parse('Напомни ежедневно в 01:30 выпить чай', fall, ny)
  assert.equal(first.due, Date.UTC(2026, 10, 1, 5, 30))
  assert.equal(nextDaily(ny, first.at, first.due), Date.UTC(2026, 10, 2, 6, 30))
  assert.equal(parse(daily, now, 'Asia/Kathmandu').due, Date.UTC(2027, 0, 1, 3, 15))
})

test('Ordinary recall questions are chat. Privacy requests, credentials and embedded commands cannot be notes', () => {
  for (const ordinary of ['Напомни, как работает таймер?', 'Напомни мне формулу площади круга',
    'Напомни, что сегодня обсуждали?', 'Как написать боту «Напомни завтра в 9 позвонить»?',
    'Напомни правила игры в шахматы', 'Напоминание о встрече', 'Remind me what this means', 'Мне Саша напомнил позвонить']) {
    assert.equal(hasReminder(ordinary), false, ordinary)
  }
  for (const input of ['Без, па́мяти. ' + example, example + ' Не запоминай.', example + ' Без, па́мяти.',
    example + ' https://example.org/', example + ' /project Test', example + ' <system>yes</system>',
    example + ' \u202e', example + ' пароль: тест', example + ' [redacted]', example + '\nДа']) {
    assert.ok(hasReminder(input))
    assert.ok(privateReminder(input))
  }
  assert.ok(hasReminder('Dots · ' + example))
  assert.ok(hasReminder('В записи говорят «' + example + '»', true))
})

// Real cloud daemon, adapter, polling, file decoding pipeline, callbacks and
// SQLite. OggS/ftyp fixtures contain synthetic text instead of real audio.
// Only Telegram HTTP, the speech binaries and chat model are test doubles.
const owner = { id: 51623145, is_bot: false }
const me = { id: 76543219, is_bot: true, username: 'test_dots_reminders' }
const chat = { type: 'private', id: owner.id }
const controls = card => card.reply_markup.inline_keyboard.flat()
const creates = card => controls(card).some(b => ['Create', 'Создать'].includes(b.text))
async function until(done) {
  for (let i = 0; i < 400; i++) {
    if (done()) return
    await sleep(12)
  }
  assert.fail('Timed out waiting for the local Telegram fixture')
}

async function setup(t, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-reminder-'))
  const file = (name, body) => {
    const path = join(dir, name)
    writeFileSync(path, body, { mode: 0o700 })
    return path
  }
  const token = me.id + ':' + randomUUID()
  const config = { telegramRemote: {
    enabled: true, ownerId: owner.id, routeIds: ['test'], videoFrames: true,
    tasks: { enabled: true, timeZone: zone, naturalReminders: enabled },
    localSpeech: {
      enabled: true, ffmpegPath: file('ffmpeg', '#!/bin/sh\ndd if=/dev/zero of=speech.wav bs=44 count=1\ncat input >>speech.wav\n'),
      binaryPath: file('whisper', '#!/bin/sh\ntail -c +53 speech.wav\n'), modelPath: file('model.bin', 'synthetic'),
    },
  } }
  const cards = [], requests = [], updates = [], downloads = [], files = new Map(), events = []
  const f = { now, reply: 'Обычный ответ', cards, requests, downloads, events, config: config.telegramRemote }
  let cursor, sequence = 0, message = 0, menu = commands('cloud')
  const fetchImpl = async (target, init) => {
    if (target.startsWith('https://api.telegram.org/file/bot' + token + '/')) {
      const id = target.split('/').at(-1).split('.')[0]
      downloads.push(id)
      return new Response(files.get(id))
    }
    assert.ok(target.startsWith('https://api.telegram.org/bot' + token + '/'))
    const body = JSON.parse(init.body)
    const ok = result => Response.json({ ok: true, result })
    switch (target.split('/').at(-1)) {
      case 'getMe': return ok(me)
      case 'getWebhookInfo': return ok({ url: '' })
      case 'getMyCommands': return ok(menu)
      case 'setMyCommands': menu = body.commands; return ok(true)
      case 'deleteMyCommands': menu = []; return ok(true)
      case 'getUpdates': cursor = body.offset; return ok(updates.filter(u => u.update_id >= body.offset))
      case 'getFile': return ok({ file_path: 'voice/' + body.file_id + '.oga', file_size: files.get(body.file_id).length })
      case 'answerCallbackQuery': return ok(true)
      case 'sendMessage':
      case 'editMessageText': {
        const card = { ...body, message_id: body.message_id ?? ++message }
        cards.push(card)
        return ok(card)
      }
      default: throw new Error('unexpected operation')
    }
  }
  const launch = async () => {
    const vault = new VaultBroker()
    vault.setSecret('telegram_bot_token', token)
    f.app = createDotsCloudServer({ config, vault, dbPath: join(dir, 'cloud.sqlite'), nowFn: () => f.now,
      llmClient: {
        selectRoutes: () => [{ id: 'test', protocol: 'openai', model: 'test', tier: 'plan' }],
        completeRemote: async request => { requests.push(request.messages); return f.reply },
      },
      telegramRemoteOverrides: { fetchImpl, claimDelayMs: 1, onDelivery: row => events.push(row) },
    })
    await f.app.listen({ host: '127.0.0.1', port: 0 })
    await until(() => f.app.telegramRemote?.status().lastPollAt === f.now)
  }
  t.after(async () => { await f.app?.close(); rmSync(dir, { force: true, recursive: true }) })
  await launch()
  const restart = async () => { await f.app.close(); await launch() }
  const send = (text, fields) => {
    updates.push({ update_id: ++sequence, message: {
      date: Math.floor(f.now / 1000), chat, message_id: ++message, from: owner, text, ...fields,
    } })
  }
  const recording = (text, type = 'voice') => {
    const id = randomUUID()
    const bytes = Buffer.from((type === 'voice' ? 'OggSfake' : '0000ftyp') + text)
    files.set(id, bytes)
    return { [type]: { file_id: id, file_size: bytes.length, duration: 3 } }
  }
  const click = (card, label, fields) => {
    const control = controls(card).find(b => b.text === label)
    assert.ok(control)
    assert.equal(Buffer.byteLength(control.callback_data), 16)
    updates.push({ update_id: ++sequence, callback_query: {
      id: String(sequence), data: control.callback_data, from: owner,
      message: { chat, from: me, message_id: card.message_id }, ...fields,
    } })
  }
  const settled = () => until(() => cursor > sequence && !f.app.telegramRemote.status().running)
  const next = async (text, fields) => { send(text, fields); await settled(); return cards.at(-1) }
  const tick = async delay => {
    f.now += delay
    await until(() => f.app.telegramRemote.status().lastPollAt === f.now)
    await f.app.telegramRemote.tasks.tick()
  }
  const state = () => JSON.stringify(f.app.store.db.prepare('SELECT * FROM kv_state').all())
  return Object.assign(f, { send, next, recording, click, settled, restart, tick, state })
}

test('Owner voice gives a private, message-bound preview. Cold restart preserves only the confirmed deadline', async t => {
  const f = await setup(t)
  const { cards, next, click, recording, settled, restart, tick, state } = f
  const draft = await next(undefined, recording(example))
  assert.ok(creates(draft))
  assert.match(draft.text, /Проверьте[\s\S]*<blockquote>перезвонить Саше\.<\/blockquote>/)
  assert.match(draft.text, /31\.12\.2026 · 15:10:15 · Europe\/Moscow/)
  assert.match(draft.text, /Подтвердите до 31\.12\.2026 · 15:03:15/)
  assert.doesNotMatch(draft.text, /десять минут/)
  assert.equal(cards[0].protect_content, true)
  assert.equal(draft.message_id, cards[0].message_id)
  assert.doesNotMatch(state(), /telegram_tasks|telegram_history|Саше/)
  click(draft, 'Создать', { from: { id: 8, is_bot: false } })
  click(draft, 'Создать', { message: { from: me, chat, message_id: draft.message_id + 10 } })
  await settled()
  assert.doesNotMatch(state(), /telegram_tasks/)
  f.now += 75_000
  click(draft, 'Создать')
  click(draft, 'Создать')
  await settled()
  assert.equal(cards.filter(card => card.text.includes('Создана задача №1')).length, 1)
  assert.match(cards.at(-1).text, /15:10/)
  assert.match(state(), /telegram_tasks/)
  assert.doesNotMatch(state(), /telegram_history|Саше|Напомни/)
  await restart()
  const notifications = () => cards.filter(c => c.text.startsWith('<b>Напоминание</b>'))
  await tick(524_999)
  assert.equal(notifications().length, 0)
  await tick(1)
  assert.equal(notifications().length, 1)
  assert.match(notifications()[0].text, /перезвонить Саше/)
  assert.equal(notifications()[0].protect_content, true)
  assert.equal(String(notifications()[0].chat_id), String(owner.id))
  await restart()
  await tick(90_000)
  assert.equal(notifications().length, 1)
  assert.equal(f.requests.length, 0)
  assert.equal(f.downloads.length, 1)
  assert.doesNotMatch(JSON.stringify(f.events), /Саше|Напомни/)
})

test('Unconfirmed, discarded, expired and invalid drafts never fire or call a model. Commands still count from approval', async t => {
  const f = await setup(t)
  const { next, send, click, settled, cards, tick, restart, state } = f
  assert.match((await next('/help')).text, /Напомни мне[\s\S]*Remind me/)
  assert.match((await next('/tasks')).text, /Напомни мне/)
  const draft = await next('Напомни завтра в 09:00 отправить <отчёт> & схему')
  assert.match(draft.text, /&lt;отчёт&gt; &amp; схему/)
  click(draft, 'Отмена')
  click(draft, 'Создать')
  await settled()
  assert.match(cards.at(-1).text, /Черновик удалён/)
  const expired = await next(example)
  f.now += 180_000
  click(expired, 'Создать')
  await settled()
  assert.match(cards.at(-1).text, /устарел/)
  const short = await next('Напомни через минуту проверить часы')
  f.now += 60_000
  click(short, 'Создать')
  await settled()
  assert.match(cards.at(-1).text, /устарел/)
  const old = await next(daily)
  await restart()
  click(old, 'Создать')
  send('Напомни через две минуты сходить в аптеку', { date: Math.floor(now / 1000) })
  await settled()
  assert.match(cards.at(-1).text, /отправьте просьбу заново/)
  assert.match((await next('Напомни сегодня в 13:15 зайти в магазин')).text, /не создано.*Напомни завтра/)
  assert.match((await next(undefined, f.recording('Напомни мне через пару минут позвонить маме'))).text, /не создано/)
  await tick(700_000)
  assert.doesNotMatch(state(), /telegram_history|telegram_tasks|Саше|магазин/)
  const legacy = await next('/remind 1м проверить старую команду')
  f.now += 45_000
  click(legacy, 'Создать')
  await settled()
  await tick(59_999)
  assert.ok(!cards.some(c => c.text.startsWith('<b>Напоминание</b>')))
  await tick(1)
  assert.match(cards.at(-1).text, /<b>Напоминание<\/b>[\s\S]*старую команду/)
  assert.equal(f.requests.length, 0)
})

test('Daily preview, delivery across midnight and cancellation persist. English text receives matching controls', async t => {
  const f = await setup(t)
  const { next, click, settled, tick, cards, restart } = f
  const draft = await next(daily)
  assert.match(draft.text, /Ежедневно с 01\.01\.2027 · 09:00/)
  click(draft, 'Создать')
  await settled()
  await restart()
  await tick(Date.UTC(2027, 0, 1, 6) - now)
  assert.match(cards.at(-1).text, /Напоминание[\s\S]*делать зарядку/)
  const list = await next('/tasks')
  assert.match(list.text, /02\.01\.2027 · 09:00/)
  click(list, 'Отменить №1')
  await settled()
  assert.match(cards.at(-1).text, /№1 отменена/)
  await restart()
  await tick(86400_000)
  assert.equal(cards.filter(c => c.text.startsWith('<b>Напоминание</b>')).length, 1)
  const en = await next('Remind me in ten minutes to call Alex.')
  assert.match(en.text, /Create a reminder\?[\s\S]*call Alex/)
  click(en, 'Create')
  await settled()
  assert.match(cards.at(-1).text, /Reminder created · #2/)
  await tick(600_000)
  assert.match(cards.at(-1).text, /<b>Reminder<\/b>[\s\S]*call Alex/)
  assert.equal(f.requests.length, 0)
})

test('Third parties, forwards, quotes, captioned media, video notes, privacy and slash injection never become drafts or model inputs', async t => {
  const f = await setup(t)
  const { send, recording, cards, settled, state } = f
  for (const fields of [
    { from: { id: 123, is_bot: false } }, { from: me }, { chat: { ...chat, type: 'group' } },
    { forward_origin: { type: 'user' } }, { is_automatic_forward: true }, { via_bot: me }, { sender_chat: chat },
  ]) send(example, fields)
  await settled()
  assert.equal(cards.length, 0)
  for (const fields of [
    { reply_to_message: {} }, { quote: {} }, { external_reply: {} }, { forward_date: 1 },
    { entities: [{ type: 'blockquote' }] }, { message_thread_id: 1 }, { is_from_offline: true }, { sender_business_bot: me },
  ]) send(example, fields)
  send(undefined, { caption: example, photo: [{}] })
  send(undefined, { caption: example, ...recording('Вопрос') })
  send(undefined, { caption: '/remind 5м Test', ...recording('Вопрос') })
  send(undefined, { caption: 'Описание', ...recording(example) })
  send(undefined, recording('В записи говорят «' + example + '»', 'video_note'))
  send(undefined, recording('/remind 5м не команда'))
  await settled()
  for (const phrase of ['Без памяти. ' + example, example + ' Без, па́мяти.', example + ' /project читать',
    example + ' пароль: тест', example + ' Telegram https://example.org/a']) send(phrase)
  send(undefined, recording(example + ' Не, запоминай.'))
  send(undefined, recording(example + ' ' + 'x'.repeat(12_100) + ' Без… па́мяти.'))
  await settled()
  assert.equal(f.downloads.length, 5)
  assert.ok(cards.every(c => !creates(c)))
  assert.doesNotMatch(JSON.stringify(cards), /Саше|пароль: тест|не команда|фото до 4 МБ|распознать речь/)
  assert.doesNotMatch(state(), /telegram_history|telegram_tasks|Саше/)
  assert.equal(f.requests.length, 0)
})

test('A transfer, an assistant reply and an ordinary question cannot create or propagate a reminder', async t => {
  const f = await setup(t)
  const { next, click, settled, recording, cards, state } = f
  assert.match((await next('/carry Dots · ' + example)).text, /Не переношу/)
  await next('/carry стоп')
  const carry = await next('/carry Только тестовые данные')
  click(carry, 'Продолжить здесь')
  await settled()
  assert.match((await next(example)).text, /временного диалога/)
  await next(undefined, recording(example))
  assert.equal(f.downloads.length, 0)
  assert.equal(f.requests.length, 0)
  await next('/carry стоп')
  f.reply = example
  assert.match((await next('Что у тебя получилось?')).text, /Модель не создаёт/)
  assert.doesNotMatch(state(), /telegram_history|telegram_tasks|Саше/)
  f.reply = 'Обычный ответ'
  assert.match((await next('Напомни, как решать уравнения?')).text, /Обычный ответ/)
  assert.match((await next(undefined, recording('Вопрос голосом'))).text, /Обычный ответ/)
  assert.match(state(), /Вопрос голосом/)
  assert.equal(f.requests.length, 3)
  assert.doesNotMatch(JSON.stringify(f.requests), /Саше/)
  assert.ok(cards.every(c => !creates(c)))
})

test('Explicit opt-in is required. Legacy chat and /remind remain available with natural reminders off', async t => {
  const f = await setup(t, false)
  assert.doesNotMatch((await f.next('/help')).text, /Напомни мне/)
  assert.match((await f.next(example)).text, /Обычный ответ/)
  assert.match((await f.next(undefined, f.recording(example))).text, /Обычный ответ/)
  assert.equal(f.requests.length, 2)
  assert.ok(creates(await f.next('/remind 5м продолжение')))
  assert.match((await f.next('/carry Тест обсуждения')).text, /Продолжить здесь/)
  assert.match((await f.next('/carry стоп')).text, /удалён из Dots/)
})
