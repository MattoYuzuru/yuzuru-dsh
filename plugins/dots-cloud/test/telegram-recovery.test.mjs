import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { commands } from '../src/remote-shared/panels.js'

const owner = { id: 91505019, is_bot: false }
const me = { id: 91006009, is_bot: true, username: 'test_restart_dot' }
const day = 86_400_000
const timeout = { timeout: 36_000, skip: process.platform === 'win32' }
const result = 'Итого 8 690, остаток 310.'
const goal = 'Пересчитай наборы с доставкой и резервом для группы «Сфера».'

async function waitFor(predicate, message) {
  for (let i = 0; i < 400; i++) {
    const value = await predicate()
    if (value) return value
    await sleep(12)
  }
  assert.fail('Deadline waiting for ' + message)
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dots-restart-'))
  const token = me.id + ':' + randomUUID(), key = randomUUID()
  const records = [], requests = [], updates = [], pending = new Map(), peer = {}
  let sequence = 0, message = 2000, rpc = 0, child
  let menu = commands('cloud', { tasks: true, projects: true, newChat: false })
  let now = Date.UTC(2026, 11, 26, 10)
  const server = createServer(async (req, res) => {
    const reply = result => res.setHeader('content-type', 'application/json').end(JSON.stringify({ ok: true, result }))
    let data = ''
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    if (req.url === '/model') {
      requests.push(body)
      if (peer.blockModel) return
      if (peer.holdModel) await new Promise(resolve => { peer.releaseModel = resolve })
      let input
      try { input = JSON.parse(body.messages.at(-1).content) } catch { input = {} }
      const content = input.owner_question ? peer.answer || 'Ответ без сохранения.' :
        !input.assignment ? peer.chatAnswer || 'Ответ обычного чата.' : input.review ? result :
          input.draft ? 'Проверка итоговой суммы.' : 'Материалы черновика.'
      return res.setHeader('content-type', 'application/json').end(JSON.stringify({
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 15 },
      }))
    }
    switch (req.url) {
      case '/getMe':
        if (peer.pollDropped) await new Promise(resolve => { peer.reconnect = resolve })
        return reply(me)
      case '/getWebhookInfo': return reply({ url: '' })
      case '/getMyCommands': return reply(menu)
      case '/setMyCommands': menu = body.commands; return reply(true)
      case '/getUpdates':
        if (peer.dropPoll && !peer.pollDropped) {
          peer.pollDropped = true
          return res.writeHead(503).end()
        }
        return reply(updates.filter(u => u.update_id >= body.offset).slice(0, 25))
      case '/sendChatAction': return reply(true)
      case '/editMessageReplyMarkup': peer.repaired = body; return reply(true)
      case '/answerCallbackQuery':
        if (body.text) peer.lastHint = body.text
        if (peer.holdButton) { peer.stalled = 'button'; return }
        return reply(true)
      case '/sendMessage':
      case '/editMessageText': {
        const card = { ...body, message_id: body.message_id ?? ++message }
        if (peer.rejectPart && card.text.includes(peer.rejectPart)) {
          peer.rejected = (peer.rejected || 0) + 1
          return res.writeHead(400).end(JSON.stringify({ error_code: 400 }))
        }
        if (req.url === '/editMessageText' && /·  В работе/.test(card.text)) {
          peer.edits = (peer.edits || 0) + 1
          if (peer.deleted) { res.writeHead(400).end(JSON.stringify({ error_code: 400 })); return }
          if (peer.limit) {
            peer.limit = false
            res.writeHead(429).end(JSON.stringify({ error_code: 429, parameters: { retry_after: 1 } }))
            return
          }
          if (peer.holdEdit) { peer.stalled = 'edit'; return }
        }
        records.push(card)
        if (peer.holdStatus && card.text.includes('Отвечаю…')) await new Promise(resolve => { peer.releaseStatus = resolve })
        if (peer.holdChat && card.text.includes('Ответ обычного чата.')) { peer.stalled = 'chat'; return }
        if (peer.holdResult && card.text.includes(result)) { peer.stalled = 'result'; return }
        return reply(card)
      }
      default: res.writeHead(400).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  function call(op, options) {
    const id = ++rpc
    const work = Promise.withResolvers()
    pending.set(id, work)
    child.send({ op, id, now, ...options })
    return work.promise
  }
  async function launch(delay = 0) {
    now += delay
    child = fork(new URL('./fixtures/telegram-process.mjs', import.meta.url), [], {
      execArgv: [], env: { HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    child.on('message', data => {
      const job = pending.get(data.id)
      pending.delete(data.id)
      if (data.failed) job?.reject(new Error('worker request failed'))
      else job?.resolve(data)
    })
    child.on('exit', () => {
      for (const work of pending.values()) work.resolve(null)
      pending.clear()
    })
    const ready = await call('start', { dbPath: join(dir, 'cloud.sqlite'), token, key, port: server.address().port, ownerId: owner.id })
    assert.ok(ready, 'cloud child online')
    return ready
  }
  async function kill(signal = 'SIGKILL') {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill(signal)
    const [exit, killed] = await exited
    child = null
    if (signal === 'SIGTERM') assert.equal(exit, 0)
    else assert.equal(killed, signal)
  }
  t.after(async () => {
    await kill()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const send = text => ({ update_id: ++sequence, message: { message_id: sequence, chat: { id: owner.id, type: 'private' },
    from: owner, text, date: Math.floor(now / 1000) } })
  const click = (card, label) => {
    const button = card.reply_markup.inline_keyboard.flat().find(b => b.text === label)
    assert.ok(button, 'button ' + label)
    return { update_id: ++sequence, callback_query: {
      id: String(sequence), data: button.callback_data, from: owner,
      message: { message_id: card.message_id, from: me, chat: { type: 'private', id: owner.id } },
    } }
  }
  const push = value => updates.push(typeof value === 'string' ? send(value) : value)
  function next(action, expected) {
    const before = records.length
    push(action)
    return waitFor(() => records.slice(before).find(card => expected.test(card.text)), expected.source)
  }
  async function begin() {
    const draft = await next('/project ' + goal, /План проекта/)
    const armed = await next(click(draft, 'Запустить до приёмки'), /План принят/)
    await next('/tasks', /В работе/)
    return armed
  }
  const advance = (delta = 5000) => { now += delta; return call('advance') }
  await launch()
  return { launch, kill, next, click, push, advance, begin, records, requests, peer, menu: () => menu, state: () => call('state') }
}

test('Live steps edit the acknowledged plan across restart and retire before acceptance, keeping one separate result', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  const board = () => f.records.filter(card => card.message_id === plan.message_id)
  const key = card => card.reply_markup.inline_keyboard.flat().find(b => b.text === 'Пауза')?.callback_data
  const start = f.records.length
  assert.match(plan.text, /Этап 1 из 3/)
  for (const [i, title] of ['Готовлю черновик', 'Проверяю факты и расчёты', 'Собираю итог'].entries()) {
    if (i === 1) { await f.kill('SIGTERM'); await f.launch() }
    await f.advance()
    const visible = await waitFor(() => board().find(card => card.text.includes(title)), title)
    assert.ok(visible.text.includes('Этап ' + (i + 1) + ' из 3'))
    assert.equal(key(visible), key(plan))
    assert.equal(f.requests.length, i + 1)
    if (i) assert.ok(visible.reply_markup.inline_keyboard.flat().some(b => b.text === 'Черновик'))
    if (i === 2) assert.ok(visible.reply_markup.inline_keyboard.flat().some(b => b.text === 'Рецензия'))
  }
  await f.advance()
  await waitFor(() => board().at(-1).text.includes('Итог отправлен'), 'retired board')
  assert.deepEqual(board().at(-1).reply_markup.inline_keyboard, [])
  const delivered = f.records.slice(start).filter(card => card.message_id !== plan.message_id)
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes(result))
  assert.equal(delivered[0].protect_content, true)
  f.push(f.click(plan, 'Остановить'))
  await f.next(f.click(delivered[0], 'Принять и завершить'), /Проект принят/)
  assert.equal(f.requests.length, 3)
})

test('A slow stage updates elapsed seconds sparingly. A click on the original Pause still aborts it', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  f.peer.blockModel = true
  const pending = f.advance()
  await waitFor(() => f.requests.length && f.peer.edits, 'working board')
  await f.advance(6000)
  assert.equal(f.peer.edits, 1)
  await f.advance(7000)
  const pulse = await waitFor(() => f.records.find(m => m.text.includes('13 с')), 'elapsed time on long stage')
  assert.equal(pulse.message_id, plan.message_id)
  assert.equal(f.peer.edits, 2)
  const paused = await f.next(f.click(plan, 'Пауза'), /Нужен ручной повтор/)
  await pending
  await f.advance(20000)
  assert.equal(f.requests.length, 1)
  assert.equal(f.records.filter(m => m.message_id === plan.message_id).at(-1), paused)
})

test('A blocked refresh during transfer preserves live edits, stop buttons and private chat isolation', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  const latest = () => f.records.filter(card => card.message_id === plan.message_id).at(-1)
  const transfer = await f.next('/carry Только временный фрагмент', /Продолжить здесь/)
  await f.next(f.click(transfer, 'Продолжить здесь'), /Следующие сообщения/)
  for (const label of ['Обновить', '‹ Задачи', 'Обновить']) {
    f.peer.lastHint = ''
    f.push(f.click(plan, label))
    await waitFor(() => f.peer.lastHint.includes('/carry стоп'), 'non-destructive hint')
    assert.equal(latest(), plan)
  }
  await f.advance()
  await waitFor(() => latest().text.includes('Готовлю черновик'), 'same board still updating')
  assert.doesNotMatch(latest().text, /временный фрагмент/)
  assert.equal(f.requests.length, 1)
  assert.doesNotMatch(JSON.stringify(f.requests), /временный фрагмент/)
  await f.next(f.click(plan, 'Пауза'), /На паузе/)
  await f.advance()
  assert.equal(f.requests.length, 1)
  await f.next('/project стоп', /Проект остановлен/)
  await f.next('/carry', /Временный диалог/)
})

test('Explicit refresh and draft reading retain focus until returning to the live board', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  await f.advance()
  const changed = await f.next(f.click(plan, 'Обновить'), /Этап 2 из 3/)
  const draft = await f.next(f.click(changed, 'Черновик'), /Материалы черновика/)
  await f.advance()
  assert.equal(f.requests.length, 2)
  assert.equal(f.records.filter(c => c.message_id === plan.message_id).at(-1), draft)
  await f.next(f.click(draft, 'К проекту'), /Этап 3 из 3/)
  await f.advance()
  const finalizing = await waitFor(() => f.records.find(c => c.text.includes('Собираю итог')), 'live again')
  assert.equal(finalizing.message_id, plan.message_id)
  await f.advance()
  assert.equal(f.requests.length, 3)
})

test('A stalled edit neither delays the model nor overwrites manual Pause and task navigation', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  f.peer.holdEdit = true
  await f.advance()
  await waitFor(() => f.peer.stalled === 'edit', 'held progress edit')
  assert.equal(f.requests.length, 1)
  const paused = await f.next(f.click(plan, 'Пауза'), /На паузе/)
  assert.equal(paused.message_id, plan.message_id)
  f.peer.holdEdit = false
  await f.advance()
  assert.equal(f.requests.length, 1)
  const running = await f.next(f.click(paused, 'Продолжить'), /План принят/)
  const tasks = await f.next(f.click(running, '‹ Задачи'), /Открыть проект|Напоминаний и наблюдений нет/)
  await f.advance()
  await f.advance()
  await f.advance()
  await waitFor(() => f.records.some(c => c.text.includes(result)), 'ordinary final notice')
  assert.equal(f.records.filter(c => c.message_id === plan.message_id).at(-1), tasks)
  assert.equal(f.requests.length, 3)
})

for (const mode of ['deleted', 'limit']) test('No new progress message or paid replay after ' + mode, timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  const start = f.records.length
  f.peer[mode] = true
  await f.advance()
  await waitFor(() => f.peer.edits, 'first edit')
  await f.advance()
  await f.advance()
  await f.advance()
  if (mode === 'limit') {
    await sleep(1100)
    await f.advance()
  }
  await waitFor(() => f.records.some(c => c.text.includes(result)), 'final notice')
  const sent = f.records.slice(start).filter(c => c.message_id !== plan.message_id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Жду приёмки/)
  assert.equal(f.requests.length, 3)
  if (mode === 'deleted') assert.equal(f.peer.edits, 1)
})

test('SIGKILL during model work, restart with the same SQLite WAL, delayed result, explicit owner-only discussion and TTL', timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  f.peer.blockModel = true
  const unfinished = f.advance()
  await waitFor(() => f.requests.length === 1, 'provider dispatch')
  await f.kill()
  await unfinished
  f.peer.blockModel = false
  const restored = await f.launch()
  assert.ok(restored.spent > 0)
  await f.advance()
  assert.equal(f.requests.length, 1)
  const paused = await f.next('/project', /Нужен ручной повтор/)
  await f.next(f.click(paused, 'Повторить этап'), /План принят/)
  await f.advance()
  assert.equal(f.requests.length, 2)
  await f.kill()
  await f.launch()
  await f.advance()
  await f.advance()
  assert.equal(f.requests.length, 4)
  await f.kill()
  await f.launch(12 * 60_000)
  await f.advance()
  assert.ok(!f.records.some(m => m.text.includes(result)))
  const waiting = await f.next('/project', /Результат сохранён/)
  const ready = await f.next(f.click(waiting, 'Показать без повторной оплаты'), /Жду приёмки/)
  const preview = await f.next(f.click(ready, 'Обсудить итог'), /Продолжить здесь/)
  assert.match(preview.text, /отдельно от проекта/)
  assert.ok(preview.text.includes(result))
  assert.doesNotMatch(preview.text, /Сфера|черновика|Проверка итоговой/)
  await f.next(f.click(preview, 'Продолжить здесь'), /Следующие сообщения/)
  assert.equal(f.requests.length, 4)
  await f.next('Какой остаток?', /Ответ без сохранения/)
  await waitFor(async () => !(await f.state()).running, 'first reply')
  await f.next('А если удвоить?', /Ответ без сохранения/)
  const body = JSON.parse(f.requests[5].messages.at(-1).content)
  assert.equal(body.excerpt, result)
  assert.deepEqual(body.prior_turns.map(row => row.text), ['Какой остаток?', 'Ответ без сохранения.'])
  assert.equal(f.requests[4].tools, undefined)
  assert.doesNotMatch(JSON.stringify(f.requests.slice(4)), /Сфера|Проверка итоговой|Материалы черновика/)
  assert.equal((await f.state()).rows, 0)
  const home = await f.next('/carry', /Временный диалог/)
  const pick = await f.next(f.click(home, 'Перенести на компьютер'), /Выбрано 0/)
  const label = pick.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Контекст')).text
  const selected = await f.next(f.click(pick, label), /Выбрано 1/)
  const output = await f.next(f.click(selected, 'Готово для копирования'), /<pre>/)
  assert.equal(output.text, '<pre>/carry\n' + result + '</pre>')
  await f.kill()
  await f.launch(day + 1000)
  await f.next('Ещё вопрос', /Временный диалог закрыт/)
  await f.next('/carry стоп', /удалён из Dots/)
  const expired = await f.next('/project', /Срок проекта истёк/)
  assert.doesNotMatch(expired.text, /Сфера|остаток/)
  assert.equal(f.requests.length, 6)
  assert.equal((await f.state()).rows, 0)
})

test('Process killed after Telegram received the result cannot repeat it, including after graceful SIGTERM', timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  for (let i = 0; i < 3; i++) await f.advance()
  f.peer.holdResult = true
  const delivering = f.advance()
  await waitFor(() => f.peer.stalled === 'result', 'Telegram receipt')
  await f.kill()
  await delivering
  f.peer.holdResult = false
  f.push(f.click(f.records.find(m => m.text.includes(result)), 'Принять и завершить'))
  await f.launch()
  await f.advance()
  await f.kill('SIGTERM')
  await f.launch()
  await f.advance()
  assert.equal(f.records.filter(m => m.text.includes(result)).length, 1)
  const pending = await f.next('/project', /Доставка не подтверждена/)
  const shown = await f.next(f.click(pending, 'Показать без повторной оплаты'), /Жду приёмки/)
  await f.next(f.click(shown, 'Принять и завершить'), /Проект принят/)
  await f.kill('SIGTERM')
  await f.launch()
  const idle = await f.next('/project', /Пришлите задачу/)
  assert.ok(!idle.text.includes(result))
  assert.equal(f.requests.length, 3)
})

test('Restored private stop is durable even when killed before Telegram callback acknowledgement, while start buttons expire', timeout, async t => {
  const f = await fixture(t)
  const armed = await f.begin()
  await f.kill()
  f.peer.holdButton = true
  f.push(f.click(armed, 'Остановить'))
  await f.launch(5000)
  await waitFor(() => f.peer.stalled === 'button', 'stop acknowledgement')
  await f.kill()
  f.peer.holdButton = false
  await f.launch()
  await f.advance()
  await f.advance()
  const idle = await f.next('/project', /Пришлите задачу/)
  assert.doesNotMatch(idle.text, /Сфера/)
  assert.equal(f.requests.length, 0)
})

test('The project deadline shortens a transferred conversation, with no silent return to memory or history', timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  for (let i = 0; i < 4; i++) await f.advance()
  await f.kill('SIGTERM')
  await f.launch(day - 35_000)
  const ready = await f.next('/project', /Жду приёмки/)
  const preview = await f.next(f.click(ready, 'Обсудить итог'), /Продолжить здесь/)
  await f.next(f.click(preview, 'Продолжить здесь'), /Следующие сообщения/)
  await f.advance(16_000)
  await f.next('Итог?', /Временный диалог закрыт/)
  assert.equal(f.requests.length, 3)
  assert.equal((await f.state()).rows, 0)
  await f.next('/carry стоп', /удалён из Dots/)
  await f.next('/project', /Срок проекта истёк/)
})

test('A process killed while acknowledging the discussion button cannot send the next question to normal chat', timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  for (let i = 0; i < 4; i++) await f.advance()
  const ready = await f.next('/project', /Жду приёмки/)
  f.peer.holdButton = true
  f.push(f.click(ready, 'Обсудить итог'))
  await waitFor(() => f.peer.stalled === 'button', 'discussion callback')
  await f.kill()
  f.peer.holdButton = false
  await f.launch()
  await f.next('Итог?', /Временный диалог закрыт/)
  assert.equal(f.requests.length, 3)
  assert.equal((await f.state()).rows, 0)
  await f.next('/carry стоп', /удалён из Dots/)
  await f.next('/project', /Жду приёмки/)
})

test('Only stops survive. Cold start cannot approve an old project but honors a pending pause', timeout, async t => {
  const f = await fixture(t)
  const draft = await f.next('/project ' + goal, /План проекта/)
  await f.kill()
  f.push(f.click(draft, 'Запустить до приёмки'))
  await f.launch()
  await f.advance()
  const idle = await f.next('/project', /Пришлите задачу/)
  assert.doesNotMatch(idle.text, /Сфера/)
  assert.equal(f.requests.length, 0)
  const armed = await f.begin()
  await f.kill()
  f.push(f.click(armed, 'Пауза'))
  await f.launch(5500)
  await f.advance()
  await f.next('/project', /На паузе/)
  assert.equal(f.requests.length, 0)
})

for (const end of ['Stop', 'Expiry']) test(end + ' between Telegram chunks cancels temporary delivery without leaving private mode', timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  for (let i = 0; i < 4; i++) await f.advance()
  const ready = await f.next('/project', /Жду приёмки/)
  const preview = await f.next(f.click(ready, 'Обсудить итог'), /Продолжить здесь/)
  await f.next(f.click(preview, 'Продолжить здесь'), /Следующие сообщения/)
  f.peer.answer = 'Начало ответа. ' + 'Подтверждена сумма. '.repeat(215) + 'Заключительный абзац.'
  const chunk = await f.next('Подробности?', /Начало ответа/)
  assert.doesNotMatch(chunk.text, /Заключительный абзац/)
  if (end === 'Stop') await f.next('/project стоп', /Проект остановлен/)
  else await f.advance(20 * 60_000)
  await waitFor(async () => !(await f.state()).running, 'stopped discussion')
  assert.ok(!f.records.some(m => m.text.includes('Заключительный абзац')))
  await f.next('Ещё вопрос', /Временный диалог закрыт/)
  assert.equal(f.requests.length, 4)
  assert.equal((await f.state()).rows, 0)
})

test('Cloud /new requires an unexpired personal confirmation. Old menus upgrade and ordinary context alone starts over', timeout, async t => {
  const f = await fixture(t)
  assert.deepEqual(f.menu(), commands('cloud', { tasks: true, projects: true }))
  assert.ok(f.menu().some(row => row.command === 'new'))
  assert.ok(!commands('local').some(row => row.command === 'new'))
  await f.next('/new', /пока нет реплик/)
  await f.next('Проверка первого контекста', /Ответ обычного чата/)
  await waitFor(async () => !(await f.state()).running, 'first turn')
  const history = await f.next('/history', /Проверка первого контекста/)
  const preview = await f.next(f.click(history, 'Начать заново'), /Реплик в контексте · 2/)
  assert.match(preview.text, /Cloud Dot/)
  assert.match(preview.text, /deepseek-flash/)
  assert.doesNotMatch(preview.text, /Проверка первого контекста/)
  await f.next(f.click(preview, 'Отмена'), /Проверка первого контекста/)
  const stale = await f.next('/new', /Реплик в контексте · 2/)
  await f.next('Второй вопрос', /Ответ обычного чата/)
  await waitFor(async () => !(await f.state()).running, 'second turn')
  await f.next(f.click(stale, 'Сбросить контекст'), /подтверждение устарело/)
  const expires = await f.next('/new', /Реплик в контексте · 4/)
  await f.advance(180_001)
  await f.next(f.click(expires, 'Сбросить контекст'), /подтверждение устарело/)
  const old = await f.next('/new', /Реплик в контексте · 4/)
  await f.kill()
  f.push(f.click(old, 'Сбросить контекст'))
  await f.launch()
  await f.next('/history', /Проверка первого контекста/)
  const armed = await f.begin()
  await f.next(f.click(armed, 'Пауза'), /На паузе/)
  const reset = await f.next('/new', /Реплик в контексте · 4/)
  const foreign = f.click(reset, 'Сбросить контекст')
  foreign.callback_query.from = { ...owner, id: owner.id + 1 }
  foreign.callback_query.message.chat.id = owner.id + 1
  f.push(foreign)
  await f.next(f.click(reset, 'Сбросить контекст'), /Контекст очищен/)
  assert.ok(f.records.every(m => String(m.chat_id) === String(owner.id)))
  await f.kill('SIGTERM')
  await f.launch()
  await f.next('/history', /Здесь появятся последние сообщения/)
  await f.next('/project', /На паузе/)
  await f.next('Свежий вопрос', /Ответ обычного чата/)
  const messages = JSON.stringify(f.requests.at(-1).messages)
  assert.doesNotMatch(messages, /Второй вопрос|Проверка первого контекста|Ответ обычного чата/)
  assert.match(messages, /Свежий вопрос/)
  assert.equal(f.requests.length, 3)
})

test('Busy answers and /carry never reset ordinary history in response to /new', timeout, async t => {
  const f = await fixture(t)
  await f.next('Мой вопрос', /Ответ обычного чата/)
  await waitFor(async () => !(await f.state()).running, 'first response')
  f.peer.blockModel = true
  f.push('Второй вопрос')
  await waitFor(() => f.requests.length === 2, 'active provider call')
  await f.next('/new', /Сначала дождитесь ответа/)
  await f.next('/stop', /Ответ остановлен/)
  await f.next('/carry Тест обсуждения', /Продолжить здесь/)
  await f.next('/new', /Продолжить здесь/)
  await f.next('/carry стоп', /удалён из Dots/)
  await f.next('/history', /Мой вопрос/)
  assert.equal(f.requests.length, 2)
})

test('Redundant /carry stop during ordinary chat leaves both the queue and later questions usable', timeout, async t => {
  const f = await fixture(t)
  f.peer.holdModel = true
  f.push('Первый вопрос')
  await waitFor(() => f.peer.releaseModel, 'active foreground turn')
  await f.next('Второй вопрос', /В очереди/)
  await f.next('/carry стоп', /Временный диалог не открыт/)
  await f.next('/carry Текст с компьютера', /дождитесь ответа/)
  await f.next('/carry@' + me.username + ' STOP  ', /удалён из Dots/)
  f.peer.holdModel = false
  f.peer.releaseModel()
  await waitFor(async () => !(await f.state()).running, 'queue drained')
  assert.equal(f.requests.length, 2)
  const answer = await f.next('Третий вопрос', /Ответ обычного чата|Временный диалог/)
  assert.match(answer.text, /Ответ обычного чата/)
  assert.equal(f.requests.length, 3)
})

for (const cancel of [false, true]) test('A /status update overlapping queued dispatch ' +
  (cancel ? 'still drains a subsequent stop before paying' : 'does not pause the project'), timeout, async t => {
  const f = await fixture(t)
  await f.begin()
  f.peer.holdModel = true
  f.push('Долгий вопрос')
  await waitFor(() => f.peer.releaseModel, 'active foreground turn')
  const queued = f.advance()
  await waitFor(async () => (await f.state()).scheduled === 1, 'queued draft')
  f.peer.holdStatus = true
  f.push('/status')
  if (cancel) f.push('/project стоп')
  await waitFor(() => f.peer.releaseStatus, 'Telegram processing the owner update')
  f.peer.holdModel = false
  f.peer.releaseModel()
  await queued
  assert.equal(f.requests.length, 1)
  f.peer.releaseStatus()
  const card = await f.next('/project', /План проекта|Попыток · 0 из 4|Пришлите задачу/)
  if (cancel) assert.match(card.text, /Пришлите задачу/)
  else assert.match(card.text, /В работе/)
  await f.advance()
  assert.equal(f.requests.length, cancel ? 1 : 2)
  if (!cancel) {
    assert.match(f.requests.at(-1).messages[0].content, /черновик/)
    for (let n = 0; n < 3; n++) await f.advance()
    assert.equal(f.requests.length, 4)
    assert.equal(f.records.filter(m => m.text.includes(result)).length, 1)
  }
})

test('A rejected second part leaves the first visible and explains that history cannot restore the rest', timeout, async t => {
  const f = await fixture(t)
  f.peer.rejectPart = 'Последняя фраза.'
  f.peer.chatAnswer = 'Начало ответа. ' + 'Подтверждена сумма. '.repeat(165) + f.peer.rejectPart
  const notice = await f.next('Подробный расчёт', /Не удалось доставить весь ответ/)
  const first = f.records.find(card => card.text.includes('Начало ответа.'))
  assert.ok(first)
  assert.notEqual(first.message_id, notice.message_id)
  assert.equal(f.peer.rejected, 1)
  assert.equal(f.requests.length, 1)
  assert.match(notice.text, /восстановить продолжение нельзя/)
  assert.doesNotMatch(notice.text, /Проверьте \/history/)
  const status = await f.next('/status', /Доставка предыдущего ответа/)
  assert.match(status.text, /фрагмент|начал/)
  const history = await f.next('/history', /Начало ответа/)
  assert.doesNotMatch(history.text, /Последняя фраза/)
  assert.equal(f.requests.length, 1)
})

test('SIGKILL with a saved answer and no Telegram receipt repairs only that exact existing message once', timeout, async t => {
  const f = await fixture(t)
  f.peer.holdChat = true
  f.push('Рассчитай сумму')
  await waitFor(() => f.peer.stalled === 'chat', 'answer ready without delivery receipt')
  const original = f.records.find(m => m.text.includes('Ответ обычного чата.'))
  await f.kill()
  f.peer.holdChat = false
  await f.launch()
  await waitFor(() => f.records.filter(m => m.text.includes('Ответ обычного чата.')).length === 2, 'restored edit')
  assert.equal(f.records.at(-1).message_id, original.message_id)
  assert.ok(f.records.every(m => m.message_id === original.message_id))
  await f.next('/status', /На связи/)
  await f.kill('SIGTERM')
  await f.launch()
  await f.next('/status', /На связи/)
  assert.equal(f.requests.length, 1)
  assert.equal(f.records.filter(m => m.text.includes('Ответ обычного чата.')).length, 2)
})

test('Unconfirmed one-turn private answer is never restored, overwritten, or silently regenerated', timeout, async t => {
  const f = await fixture(t)
  f.peer.holdChat = true
  f.push('Без памяти. Объясни расчёт')
  await waitFor(() => f.peer.stalled === 'chat', 'private answer pending')
  const original = f.records.at(-1)
  await f.kill()
  f.peer.holdChat = false
  await f.launch()
  await waitFor(() => f.peer.repaired, 'retire stale stop button')
  assert.equal(f.peer.repaired.message_id, original.message_id)
  assert.ok(!f.peer.repaired.text)
  assert.equal((await f.state()).rows, 0)
  assert.equal(f.requests.length, 1)
  assert.equal(f.records.at(-1), original)
})

test('A delayed Pause from before manual Refresh remains attached to this stage across a restart', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  await f.next(f.click(plan, 'Обновить'), /Этап 1 из 3/)
  await f.kill('SIGTERM')
  f.push(f.click(plan, 'Пауза'))
  await f.launch()
  const card = await f.next('/project', /На паузе|В работе/)
  await f.advance()
  assert.equal(f.requests.length, 0)
  assert.match(card.text, /На паузе/)
})

test('A delayed cancellation from a refreshed task list still protects that reminder after restart', timeout, async t => {
  const f = await fixture(t)
  const draft = await f.next('/remind 1м Поезд', /Создать напоминание/)
  const created = await f.next(f.click(draft, 'Создать'), /Создана задача №1/)
  await f.next(f.click(created, 'Обновить'), /Поезд/)
  await f.kill('SIGTERM')
  f.push(f.click(created, 'Отменить №1'))
  await f.launch(60_000)
  const card = await f.next('/tasks', /Отменено|Поезд|Доставлено/)
  await f.advance()
  assert.match(card.text, /Отменено/)
  assert.ok(!f.records.some(m => m.text.startsWith('<b>Напоминание</b>')))
})

test('A transient polling outage keeps the paid draft. A queued Pause still blocks the next stage', timeout, async t => {
  const f = await fixture(t)
  const plan = await f.begin()
  f.peer.holdModel = true
  const running = f.advance()
  await waitFor(() => f.peer.releaseModel, 'in-flight model')
  f.peer.dropPoll = true
  await waitFor(() => f.peer.pollDropped, 'temporarily failed Telegram poll')
  f.push(f.click(plan, 'Пауза'))
  await waitFor(() => f.peer.reconnect, 'Telegram reconnect')
  f.peer.holdModel = false
  f.peer.releaseModel()
  await running
  f.peer.pollDropped = false
  f.peer.dropPoll = false
  f.peer.reconnect()
  const card = await f.next('/project', /На паузе|Нужен ручной повтор/)
  assert.match(card.text, /На паузе/)
  assert.match(card.text, /✓  Подготовить черновик/)
  await f.kill('SIGTERM')
  await f.launch()
  await f.advance()
  assert.equal(f.requests.length, 1)
  const paused = await f.next('/project', /На паузе/)
  await f.next(f.click(paused, 'Продолжить'), /Этап 2 из 3/)
  await f.advance()
  assert.equal(f.requests.length, 2)
  assert.match(f.requests.at(-1).messages[0].content, /рецензию/)
})
