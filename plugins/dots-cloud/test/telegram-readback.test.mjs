import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createDotsCloudServer } from '../src/server.js'
import { VaultBroker } from '../src/vault.js'
import { commands } from '../src/remote-shared/panels.js'
import { telegramReadback } from '../src/telegram-readback.js'

const owner = { id: 91505019, is_bot: false }
const me = { id: 91006009, is_bot: true, username: 'test_readback_dot' }
const chat = { type: 'private', id: owner.id }
const reply = 'Встреча в 14:30. Останется 1 270 рублей.'
const bytes = Buffer.from('synthetic voice')
const keys = card => card.reply_markup.inline_keyboard.flat()
const button = card => keys(card).find(row => /Слушать|Listen/.test(row.text))

async function until(fn) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return
    await sleep(12)
  }
  assert.fail('Timed out waiting for a synthetic owner interaction')
}

async function setup(t, { enabled = true, timeoutMs, ttlMs, cleanupDelayMs = 50 } = {}) {
  const config = { telegramRemote: {
    enabled: true, ownerId: owner.id, routeIds: ['first', 'second'],
    bots: [{ id: 'dot', prompt: 'SYSTEM ONLY' }, { id: 'other' }], web: true,
    readback: { enabled, voice: 'natasha' },
  } }
  const vault = new VaultBroker()
  vault.setSecret('telegram_bot_token', me.id + ':' + randomUUID())
  const now = Date.now()
  const peer = { cards: [], edits: [], voices: [], speech: [], methods: [], requests: [], events: [], now, reply,
    menu: commands('cloud', { readback: !enabled }) }
  const updates = []
  let sequence = 0, message = 0, cursor = 0
  const fetchImpl = async (target, init) => {
    const method = target.split('/').at(-1)
    peer.methods.push(method)
    const ok = result => Response.json({ ok: true, result })
    if (method === 'sendVoice') {
      peer.voices.push(init)
      if (peer.lose) throw new Error('confidential transport diagnostics')
      return ok({ message_id: ++message, chat, voice: {} })
    }
    const body = JSON.parse(init.body)
    switch (method) {
      case 'getMe': return ok(me)
      case 'getWebhookInfo': return ok({ url: '' })
      case 'getMyCommands': return ok(peer.menu)
      case 'setMyCommands': peer.menu = body.commands; return ok(true)
      case 'deleteMyCommands': return ok(true)
      case 'getUpdates': cursor = body.offset; return ok(updates.filter(update => update.update_id >= body.offset))
      case 'sendChatAction': return ok(true)
      case 'answerCallbackQuery':
        if (peer.ack) await peer.ack()
        return ok(true)
      case 'editMessageReplyMarkup': {
        peer.edits.push(body)
        if (peer.edit) return peer.edit(body, init.signal)
        const card = peer.cards.findLast(c => c.message_id === body.message_id)
        card.reply_markup = body.reply_markup
        return ok(card)
      }
      case 'sendMessage':
      case 'editMessageText': {
        const card = { ...body, message_id: body.message_id ?? ++message }
        if (peer.reject && card.text.includes(peer.reply)) {
          return Response.json({ ok: false, error_code: 400 }, { status: 400 })
        }
        peer.cards.push(card)
        return ok(card)
      }
      default: throw new Error('unexpected operation')
    }
  }
  const llmClient = {
    selectRoutes: () => config.telegramRemote.routeIds.map(id => ({
      id, protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', tier: 'cash',
    })),
    lookupRemote: async () => [{ url: 'https://news.example.org', title: 'Source', excerpt: 'Web result' }],
    completeRemote: async request => { peer.requests.push(request); return peer.reply },
  }
  const synthesize = async (text, signal) => {
    peer.speech.push({ text, signal })
    if (peer.synthesize) return peer.synthesize(signal)
    return bytes
  }
  const app = createDotsCloudServer({ config, vault, llmClient, nowFn: () => peer.now,
    telegramRemoteOverrides: { fetchImpl, claimDelayMs: 1, onDelivery: row => peer.events.push(row),
      ...(enabled && { createReadback: options => telegramReadback({ ...options, synthesize, timeoutMs, ttlMs, cleanupDelayMs }) }) } })
  t.after(() => app.close())
  await app.listen({ host: '127.0.0.1', port: 0 })
  const status = () => app.telegramRemote?.status()
  await until(() => status()?.lastPollAt)
  const send = (text, fields) => {
    updates.push({ update_id: ++sequence, message: {
      date: Math.floor(peer.now / 1000), chat, message_id: ++message, from: owner, text, ...fields,
    } })
  }
  const click = (card, control = button(card), fields = {}) => {
    assert.ok(control)
    updates.push({ update_id: ++sequence, callback_query: {
      id: String(sequence), data: control.callback_data, from: owner,
      message: { chat, from: me, message_id: card.message_id, reply_markup: structuredClone(card.reply_markup) }, ...fields,
    } })
  }
  const settled = () => until(() => cursor > sequence && !status().running && !status().reading)
  const next = async (text, fields) => {
    send(text, fields)
    await settled()
    return peer.cards.at(-1)
  }
  const state = () => app.store.getKv('telegram_remote:' + me.id)
  return Object.assign(peer, { app, config: config.telegramRemote, state, send, click, settled, next, status })
}

test('Feature is opt-in. Both upgrades and removal recognize exactly the old Dots Cloud menus', async t => {
  assert.ok(!commands('local', { readback: true }).some(row => row.command === 'listen'))
  const f = await setup(t, { enabled: false })
  assert.ok(!f.menu.some(row => row.command === 'listen'))
  assert.doesNotMatch((await f.next('/help')).text, /listen/)
  assert.equal(button(await f.next('Вопрос')), undefined)
  await f.next('/listen')
  assert.equal(f.requests.length, 1)
  assert.equal(f.voices.length, 0)
})

test('One explicit owner request posts one protected Ogg upload anchored to the confirmed answer', async t => {
  const f = await setup(t)
  assert.ok(f.menu.some(row => row.command === 'listen'))
  assert.match((await f.next('/help')).text, /\/голос[\s\S]*Use \/listen/)
  const card = await f.next('Зачитай расписание')
  assert.ok(button(card))
  assert.equal(f.speech.length, 0)
  const before = f.state()
  f.send('/голос')
  f.send('/listen')
  f.click(card)
  await f.settled()
  assert.equal(f.voices.length, 1)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.speech.map(row => row.text), ['Встреча в четырнадцать тридцать. Останется 1270 рублей.'])
  const [{ body, redirect, method }] = f.voices
  assert.equal(method, 'POST')
  assert.equal(redirect, 'error')
  assert.equal(body.get('chat_id'), String(owner.id))
  assert.equal(body.get('disable_notification'), 'true')
  assert.equal(body.get('protect_content'), 'true')
  assert.equal(body.get('voice').type, 'audio/ogg')
  assert.deepEqual(Buffer.from(await body.get('voice').arrayBuffer()), bytes)
  assert.equal(body.get('caption'), null)
  assert.deepEqual(JSON.parse(body.get('reply_parameters')), { message_id: card.message_id, allow_sending_without_reply: false })
  assert.doesNotMatch(JSON.stringify([before, f.state(), f.status(), f.events]), /Встреча|расписание|SYSTEM ONLY|synthetic voice/)
})

test('Old buttons, threads, forwarded, wrong owner, quote, caption and arbitrary text inputs never synthesize', async t => {
  const f = await setup(t)
  const old = structuredClone(await f.next('Первый'))
  f.reply = 'Свежий ответ. '.repeat(100)
  const english = { ...owner, language_code: 'en-US' }
  const current = await f.next('Второй', { from: english })
  assert.match(button(current).text, /Listen to excerpt/)
  f.click(old)
  f.click(current, undefined, { from: { ...owner, id: owner.id + 1 } })
  f.send('/listen', { chat: { ...chat, type: 'group' } })
  f.send('/listen', { from: { ...owner, id: owner.id + 1 } })
  f.send('/listen', { forward_origin: {} })
  f.send('/listen', { message_thread_id: 555 })
  f.send('/listen', { reply_to_message: { message_id: old.message_id } })
  f.send('/listen произвольный текст')
  f.send('/listen@anotherbot')
  f.send(undefined, { caption: '/listen', voice: {} })
  f.send('/listen', { message_id: current.message_id - 1 })
  await f.settled()
  assert.equal(f.speech.length, 0)
  assert.equal(f.requests.length, 2)
  f.click(current, undefined, { from: english })
  await f.settled()
  assert.equal(f.speech.length, 1)
  assert.ok(f.speech[0].text.length <= 1200 && f.speech[0].text.endsWith('.'))
  assert.match(f.voices[0].body.get('caption'), /Beginning/)
})

test('Switching back, /new, expiration, withheld memory, temporary discussion and web do not resurrect a reply', async t => {
  const f = await setup(t)
  const ordinary = async () => assert.ok(button(await f.next('Привет')))
  const denied = async () => {
    assert.match((await f.next('/listen')).text, /Нет свежего/)
    assert.equal(f.speech.length, 0)
  }
  await ordinary()
  await f.next('/model second')
  await f.next('/model first')
  await denied()
  await ordinary()
  await f.next('/bots other')
  await f.next('/bots dot')
  await denied()
  await ordinary()
  await f.next('/new')
  await denied()
  await ordinary()
  f.app.store.upsertBot({ id: 'dot', enabled: false })
  f.app.store.upsertBot({ id: 'dot', enabled: true })
  await denied()
  await ordinary()
  f.now += 300_001
  await denied()
  await ordinary()
  assert.ok(!button(await f.next('Не запоминай мой вопрос')))
  await denied()
  assert.ok(!button(await f.next('Без памяти, подскажи про дождь')))
  await denied()
  await ordinary()
  const web = await f.next('/search тест')
  assert.match(web.text, /Источники/)
  assert.ok(!button(web))
  await denied()
  await ordinary()
  const preview = await f.next('/carry На собрании были участники')
  f.click(preview, keys(preview).find(b => b.text === 'Продолжить здесь'))
  await f.settled()
  const answer = await f.next('Сколько человек?')
  assert.match(answer.text, /временный диалог/)
  assert.ok(!button(answer))
  await denied()
  await f.next('/carry стоп')
  await denied()
  await f.next('/history')
  await denied()
  f.reject = true
  await f.next('Не доставленный ответ')
  await denied()
})

test('Revocation, pause and /stop interrupt in-flight processing. The poller stays responsive', async t => {
  const f = await setup(t)
  f.synthesize = signal => sleep(10000, bytes, { signal })
  for (const action of ['/stop', '/new', 'suspend', '/model second', 'new reply', 'revoke']) {
    const count = f.speech.length
    await f.next('Привет')
    f.send('/listen')
    await until(() => f.speech.length > count)
    if (action === 'suspend') {
      f.app.runner.atc.stopAll()
      f.app.runner.atc.resumeAll()
    } else if (action === 'revoke') {
      f.send('/disconnect')
      await until(() => f.cards.at(-1).text.includes('Отключить Telegram?'))
      const card = f.cards.at(-1)
      f.click(card, keys(card).find(b => b.text === 'Отключить'))
      await until(() => f.status().error === 'revoked')
    } else f.send(action === 'new reply' ? 'Привет снова' : action)
    await until(() => f.speech.at(-1).signal.aborted)
    if (action !== 'revoke') await f.settled()
  }
  assert.equal(f.voices.length, 0)
})

test('No fallback, retry or disclosure after a deadline, ambiguous upload, or bot permission change', async t => {
  const f = await setup(t, { timeoutMs: 120 })
  f.synthesize = signal => sleep(9999, bytes, { signal })
  await f.next('Первый')
  assert.match((await f.next('/listen')).text, /слишком много времени/)
  f.lose = true
  f.synthesize = null
  await f.next('Второй')
  assert.match((await f.next('/listen')).text, /не подтверждена/)
  await f.next('/listen')
  assert.equal(f.voices.length, 1)
  assert.doesNotMatch(JSON.stringify([f.cards, f.state(), f.status()]), /confidential/)
  await f.next('Третий')
  f.synthesize = () => { f.config.bots[0].paused = true; return bytes }
  await f.next('/listen')
  assert.equal(f.voices.length, 1)
  assert.equal(f.requests.length, 3)
})

test('Button and command retire exactly the Listen row; original menu and model callbacks stay live', async t => {
  const f = await setup(t)
  for (const action of ['button', '/голос', '/listen']) {
    const card = await f.next('Расписание')
    const original = structuredClone(card)
    const before = f.edits.length
    if (action === 'button') f.click(card)
    else f.send(action)
    f.click(original)
    await f.settled()
    await until(() => f.edits.length > before)
    assert.equal(f.voices.length, before + 1)
    assert.equal(f.edits.length, before + 1)
    assert.deepEqual(f.edits.at(-1), {
      chat_id: String(owner.id), message_id: card.message_id,
      reply_markup: { inline_keyboard: [original.reply_markup.inline_keyboard[0]] },
    })
    assert.deepEqual(keys(card).map(b => b.text), ['Меню', 'Модель'])
    f.click(original)
    f.click(card, keys(card)[0])
    await f.settled()
    assert.match(f.cards.at(-1).text, /На связи/)
    f.click(card, keys(card)[1])
    await f.settled()
    assert.match(f.cards.at(-1).text, /Модель ответа/)
    assert.equal(f.edits.length, before + 1)
    assert.equal(f.voices.length, before + 1)
  }
  assert.equal(f.requests.length, 3)
})

test('Next ordinary reply invalidates only the previous Listen button; expiry removes the last one without an update', async t => {
  const f = await setup(t, { ttlMs: 1200 })
  const first = await f.next('Вчера')
  const original = structuredClone(first)
  const second = await f.next('Сегодня')
  await until(() => f.edits.length === 1)
  assert.ok(!button(first) && button(second))
  f.click(original)
  await f.settled()
  assert.equal(f.voices.length, 0)
  assert.ok(button(second))
  await until(() => f.edits.length === 2)
  assert.deepEqual(f.edits.map(e => e.message_id), [first.message_id, second.message_id])
  assert.ok(!button(second))
  await f.next('/listen')
  assert.equal(f.voices.length, 0)
  assert.equal(f.speech.length, 0)
  assert.equal(f.requests.length, 2)
})

test('Observed keyboard changes are never overwritten, including changes noticed via a different button', async t => {
  const f = await setup(t)
  const first = await f.next('Есть вопрос')
  first.reply_markup.inline_keyboard.unshift([{ text: 'Другой контрол', callback_data: 'different' }])
  f.click(first)
  await f.settled()
  const second = await f.next('Ещё вопрос')
  second.reply_markup.inline_keyboard[0][0].text = 'Новая кнопка'
  f.click(second, keys(second)[0])
  await f.settled()
  await f.next('/listen')
  await sleep(150)
  assert.equal(f.voices.length, 2)
  assert.equal(f.edits.length, 0)
  assert.equal(f.requests.length, 2)
})

test('A stalled keyboard edit is single-shot, never gates another answer, and stops on disposal', async t => {
  const f = await setup(t)
  let signal
  f.edit = async (data, guard) => {
    signal = guard
    await sleep(10000, null, { signal: guard })
  }
  const first = await f.next('Один')
  f.click(first)
  await f.settled()
  await until(() => signal)
  assert.equal(f.voices.length, 1)
  assert.ok(f.methods.indexOf('sendVoice') < f.methods.indexOf('editMessageReplyMarkup'))
  const next = await f.next('Два')
  assert.ok(button(next))
  assert.equal(f.requests.length, 2)
  assert.equal(f.edits.length, 1)
  assert.ok(!signal.aborted)
  await f.app.close()
  assert.ok(signal.aborted)
})

test('No cleanup retries on Telegram 429; duplicates cannot restart the voice job', async t => {
  const f = await setup(t)
  f.edit = () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 })
  const card = await f.next('Вопрос')
  f.click(card)
  await f.settled()
  await until(() => f.status().delivery.waitMs > 0)
  f.click(card)
  await f.settled()
  await sleep(1150)
  assert.equal(f.edits.length, 1)
  assert.equal(f.voices.length, 1)
  assert.equal(f.requests.length, 1)
})

test('Expiry while a callback acknowledgement is pending cannot start synthesis or post another notice', async t => {
  const f = await setup(t, { ttlMs: 650 })
  const card = await f.next('Вопрос')
  const count = f.cards.length
  const ack = Promise.withResolvers()
  f.ack = () => ack.promise
  f.click(card)
  await until(() => f.methods.includes('answerCallbackQuery'))
  await until(() => f.edits.length === 1)
  ack.resolve()
  await f.settled()
  assert.equal(f.cards.length, count)
  assert.equal(f.speech.length, 0)
  assert.equal(f.voices.length, 0)
  assert.ok(!button(card))
})
