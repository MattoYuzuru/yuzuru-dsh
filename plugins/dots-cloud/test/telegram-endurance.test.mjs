import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createDotsCloudServer } from '../src/server.js'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { createTelegramTasks } from '../src/telegram-tasks.js'
import { TelegramRemote } from '../src/remote-shared/telegram.js'
import { commands } from '../src/remote-shared/panels.js'
import { VaultBroker } from '../src/vault.js'

const hour = 3600_000
const start = Date.UTC(2026, 11, 15)
const owner = { id: 91505019, is_bot: false }
const me = { id: 91006009, is_bot: true, username: 'test_endurance_dot' }
const chat = { type: 'private', id: owner.id }
const channel = 'telegram_remote:' + me.id
const route = { id: 'flash', tier: 'cash', vaultKey: 'deepseek_api_key', model: 'deepseek-flash',
  protocol: 'openai', baseUrl: 'https://api.deepseek.com', telegramOnly: true,
  costPer1kIn: 0.0003, costPer1kOut: 0.0012 }

// Use the real poller, adapter, scheduler, encrypted SQLite records and cash
// accounting. Drive polls and timer ticks explicitly, without sockets or sleeps.
// Extended run: node --expose-gc test/telegram-endurance.test.mjs --long
const days = process.argv.includes('--long') ? 900 : 90
test(days + ' days of owner updates, billed projects, daily reminders and renewed watches', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dots-endurance-'))
  const token = me.id + ':' + randomUUID()
  const key = randomUUID()
  const config = {
    telegramRemote: {
      enabled: true, ownerId: owner.id, routeIds: ['flash'], web: true,
      bots: [{ id: 'north', prompt: 'persona north' }, { id: 'south', prompt: 'persona south' }],
      tasks: { enabled: true, timeZone: 'UTC', watches: true,
        projects: { enabled: true, maxUsd: 0.05, maxStartsPerDay: 1 } },
    },
    llm: { allowCashFallback: true, dailyCashBudgetUsd: 0.05, routes: [route] },
  }
  let now = start, day, seq = 0, message = 0, app, remote, adapter, poll
  let bot, loseReceipt, last, lastResult, ticking, failDraft, reserved
  const stats = { restarts: 0, duplicates: 0, chats: 0, reads: 0, stages: 0,
    reminders: 0, changes: 0, results: 0, lostReceipts: 0, failedDrafts: 0, maxStateBytes: 0, maxHistory: 0 }
  const memory = []
  const nowFn = () => now
  const menu = commands('cloud', { tasks: true, watches: true, projects: true })

  async function telegram(target, { body }) {
    const ok = result => Response.json({ ok: true, result })
    const data = JSON.parse(body)
    switch (target.split('/').at(-1)) {
      case 'getMe': return ok(me)
      case 'getWebhookInfo': return ok({ url: '' })
      case 'getMyCommands': return ok(menu)
      case 'getUpdates': {
        const batch = Promise.withResolvers()
        poll.resolve({ offset: data.offset, send: batch.resolve })
        return ok(await batch.promise)
      }
      case 'answerCallbackQuery': return ok(true)
      case 'editMessageText':
      case 'sendMessage': {
        assert.equal(String(data.chat_id), String(owner.id))
        last = { ...data, message_id: data.message_id ?? ++message }
        if (ticking && !data.message_id) {
          if (data.text.startsWith('<b>Напоминание')) stats.reminders++
          if (data.text.startsWith('<b>На странице')) stats.changes++
          if (data.text.includes('Жду приёмки')) {
            lastResult = last
            stats.results++
            if (loseReceipt) { stats.lostReceipts++; return ok({}) }
          }
        }
        return ok({ message_id: last.message_id })
      }
      default: assert.fail('Unexpected Telegram operation')
    }
  }

  async function provider(target, { body }) {
    const data = JSON.parse(body)
    if (data.url) {
      assert.equal(data.url, 'https://example.org/schedule')
      stats.reads++
      return Response.json({ content: 'Public page ' + day })
    }
    const input = data.messages.at(-1).content
    let content
    if (input.startsWith('{')) {
      assert.equal(JSON.parse(input).assignment, 'Project ' + day)
      assert.doesNotMatch(body, /persona|Chat |Public page|Daily/)
      if (failDraft) {
        failDraft = false
        stats.failedDrafts++
        const bytes = Buffer.byteLength(JSON.stringify(data.messages)) + 64
        reserved = (bytes * 0.0003 + 2048 * 0.0012) / 1000
        return Response.json({}, { status: 503 })
      }
      stats.stages++
      content = 'Report ' + day
    } else {
      assert.equal(input, 'Chat ' + bot + ' ' + day)
      assert.doesNotMatch(body, /Project |Report |Public page|Daily/)
      assert.doesNotMatch(body, bot === 'north' ? /south/ : /north/)
      assert.ok(data.messages.length <= 18)
      stats.chats++
      content = 'Answer ' + bot
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 100 } })
  }

  async function close() { await remote?.dispose(); await app?.close() }
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }) })
  async function boot() {
    if (app) { await close(); stats.restarts++ }
    const vault = new VaultBroker()
    vault.setSecret('telegram_bot_token', token)
    vault.setSecret('deepseek_api_key', key)
    app = createDotsCloudServer({ config, vault, dbPath: join(dir, 'cloud.sqlite'), nowFn })
    app.llmClient.fetchFn = provider
    adapter = createCloudAdapter({ ...app, config })
    poll = Promise.withResolvers()
    remote = new TelegramRemote({ token, ownerId: owner.id, mode: 'cloud', adapter, nowFn, fetchImpl: telegram,
      state: {
        read: () => app.store.getKv(channel),
        write: value => app.store.setKv(channel, value, now),
      },
      createTasks: controls => ({
        ...createTelegramTasks({ ...app, config, adapter, token, nowFn, ...controls }),
        start() {}, // Do not run wall-clock intervals alongside virtual ticks.
      }),
    })
    await remote.start()
    assert.equal((await poll.promise).offset, seq ? seq + 1 : 0)
  }
  async function update(event = {}) {
    const pending = await poll.promise
    poll = Promise.withResolvers()
    const item = { update_id: ++seq, ...event }
    if (item.message || item.callback_query) {
      pending.send([item, item]) // redundant owner update in the same getUpdates batch
      stats.duplicates++
    } else pending.send([item]) // unrelated update keeps polling fresh
    assert.equal((await poll.promise).offset, seq + 1)
    return last
  }
  function command(text) {
    return update({ message: { text, date: Math.floor(now / 1000), from: owner, chat, message_id: ++message } })
  }
  function click(card, label) {
    const button = card.reply_markup.inline_keyboard.flat().find(b => b.text === label)
    assert.ok(button, 'Missing button ' + label)
    return update({ callback_query: { id: String(seq + 1), from: owner, data: button.callback_data,
      message: { from: me, chat, message_id: card.message_id } } })
  }
  async function tick(time = now + 5000) {
    now = time
    await update()
    ticking = true
    await Promise.all([remote.tasks.tick(), remote.tasks.tick()])
    await setImmediate() // let asynchronous live-card edits settle
    ticking = false
    const records = app.store.db.prepare("SELECT value_json FROM kv_state WHERE key LIKE 'telegram_%'").all()
    const serialized = JSON.stringify(records)
    assert.doesNotMatch(serialized, /Project |Report |Public page|Daily notice|example\.org/)
    stats.maxStateBytes = Math.max(stats.maxStateBytes, Buffer.byteLength(serialized))
    assert.ok(stats.maxStateBytes < 32 * 1024)
  }

  await boot()
  await click(await command('/remind ежедневно 08:15 Daily notice'), 'Создать')
  for (day = 0; day < days; day++) {
    reserved = 0
    const midnight = start + day * 24 * hour
    await tick(midnight)
    if (day % 30 === 0) await click(await command('/watch https://example.org/schedule'), 'Создать')
    await tick(midnight + 5000)
    await tick(midnight + 6 * hour + 5000)
    await tick(midnight + 8.25 * hour)
    assert.equal(stats.reminders, day + 1)
    assert.equal(stats.changes, day - Math.floor(day / 30))

    bot = day % 2 ? 'south' : 'north'
    await command('/bots ' + bot)
    assert.equal(remote.status().botId, bot)
    const channelId = app.store.getKv(channel).channelId
    const context = { botId: bot, modelId: 'flash', channelId }
    await command('Chat ' + bot + ' ' + day)
    await setImmediate()
    assert.equal(remote.status().running, false)
    assert.ok(last.text.includes('Answer ' + bot))
    const history = await adapter.history(context)
    stats.maxHistory = Math.max(stats.maxHistory, history.length)
    assert.equal(history.length, Math.min(16, 2 * (Math.floor(day / 2) + 1)))

    if (day % 3 === 0) {
      failDraft = day % 12 === 0
      const plan = await command('/project Project ' + day)
      const launch = 'С паузой перед итогом'
      await click(plan, launch)
      await click(plan, launch) // a separate delayed tap must not start another project
      await tick()
      await boot()
      await tick()
      if (reserved) {
        // The failed transport could have reached the provider. A cold
        // restart must retain its full reservation, never retry silently.
        assert.ok(Math.abs(app.llmClient.spentCashTodayUsd - (0.00165 + reserved)) < 1e-10)
        const paused = await command('/project')
        assert.match(paused.text, /Нужен ручной повтор/)
        await click(paused, 'Повторить этап')
        await tick()
        await tick()
      }
      await tick()
      const review = await command('/project')
      assert.match(review.text, /Какой итог/)
      await command('/bots ' + (bot === 'north' ? 'south' : 'north'))
      const denied = await click(review, 'Краткий')
      assert.match(denied.text, /собеседника.*\/bots.*\/model/)
      await tick()
      assert.equal(stats.stages, day + 2)
      await command('/bots ' + bot)
      await click(await command('/project'), 'Подробный')
      await tick()
      loseReceipt = day % 9 === 0
      await tick()
      await boot()
      await tick()
      assert.equal(stats.results, day / 3 + 1)
      assert.match(lastResult.text, new RegExp('Report ' + day + '\\b'))
      const status = await command('/project')
      const result = loseReceipt ? await click(status, 'Показать без повторной оплаты') : status
      if (reserved) {
        assert.match(result.text, /Попыток · 4 из 4/)
        assert.doesNotMatch(result.text, /Оценка по пиковому тарифу/)
      } else {
        assert.match(result.text, /Попыток · 3 из 4/)
        assert.match(result.text, /0,00045 \$/)
      }
      await click(result, 'Принять и завершить')
      assert.match((await command('/project Extra')).text, /Лимит исчерпан/)
      assert.equal(stats.stages, day + 3)
    }
    await tick(midnight + 12 * hour + 5000)
    await tick(midnight + 18 * hour + 5000)
    assert.equal(stats.reads, 4 * (day + 1))
    const usd = app.store.getKv('llm_cash_spent_usd:' + new Date(now).toISOString().slice(0, 10))
    assert.ok(Math.abs(usd - (day % 3 ? 0.00315 : 0.0036) - reserved) < 1e-10)
    const state = app.store.getKv(channel)
    assert.ok(state.received.length <= 64 && Object.keys(state.stops ?? {}).length <= 64)
    if (globalThis.gc && (day + 1) % (days / 6) === 0) {
      globalThis.gc()
      const { heapUsed, rss } = process.memoryUsage()
      memory.push({ day: day + 1, heapUsed, rss })
    }
  }
  await tick(start + days * 24 * hour)
  assert.match((await command('/tasks')).text, /Срок наблюдения истёк/)
  assert.equal(app.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(stats.reads, days * 4)
  assert.equal(stats.chats, days)
  assert.equal(stats.failedDrafts, Math.ceil(days / 12))
  assert.equal(stats.lostReceipts, days / 9)
  t.diagnostic(JSON.stringify({ ...stats, memory }))
})
