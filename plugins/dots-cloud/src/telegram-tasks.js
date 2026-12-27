// Optional owner-only Dots Cloud scheduler. No general agent execution, desktop
// RPC, model invocation or outgoing messages to a chat selected by task data.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { clip, html } from './remote-shared/panels.js'
import { sourceLink } from './remote-shared/public-web.js'
import { shouldSkipMemory } from './memory-choices.js'
import { validateWeb } from './deepseek-web.js'
import { containsBankCardPan, containsPrivateKeyMaterial } from './vault.js'
import { nextDaily, parseReminder, wallLabel } from './reminder-time.js'
import { hasReminder, parseNaturalReminder, privateReminder, reminderIntent } from './natural-reminder.js'
import { createProjects } from './telegram-projects.js'

const hour = 3600_000
const day = 24 * hour
const maxSends = 24
const scheduled = task => Math.min(task.deferred?.at ?? task.due, task.until ?? Infinity)
const labels = {
  pending: 'Ждёт срока', checking: 'Проверяю страницу', baseline: 'Есть образец', stable: 'Без изменений',
  sent: 'Доставлено', changed: 'Страница изменилась', cancelled: 'Отменено', missed: 'Срок прошёл',
  uncertain: 'Доставка не подтверждена', interrupted: 'Проверка прервана', failed: 'Проверка не удалась',
  limited: 'Достигнут лимит', halted: 'Остановлено после ошибок', expired: 'Срок наблюдения истёк',
  deferred: 'Доставка отложена Telegram', rejected: 'Telegram отклонил отправку', offline: 'Жду связи с Telegram',
}
const draftMs = 3 * 60_000
const naturalHelp = [
  'Напишите или скажите «Напомни мне через десять минут перезвонить Саше». Проверьте время и нажмите «Создать».',
  'Try “Remind me tomorrow at 9 am to call Alex”. Review the time and tap Create.',
]
const precise = (zone, ms) => wallLabel(zone, ms) + ':' + new Date(ms).toISOString().slice(17, 19)
const denied = 'Не сохраняю ключи, пароли и сообщения с просьбой ничего не запоминать.'
const validNote = value => value && value.length <= 280 && !shouldSkipMemory(value)
  && !containsBankCardPan(value) && !containsPrivateKeyMaterial(value)
  && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]|\b(?:sk-[\w-]{12,}|gh[pors]_[\w-]{12,}|bearer\s+\S+)|(?:token|secret|password|api[_-]?key)\s*[:=]/iu.test(value)

function summary(task) {
  return task.kind === 'watch' ? 'Страница · ' + new URL(task.url).hostname
    : (task.kind === 'daily' ? 'Ежедневно · ' : '') + clip(task.text, 84)
}

function initialState() {
  return { sequence: 0, items: [], sends: [], checks: [], cooldown: 0 }
}

// The channel changes on bot token rotation or reassignment. Consent and
// encrypted content from a prior pairing never cross that boundary.
function privateState(store, token, channelId, kind = 'tasks') {
  const name = 'telegram_' + kind + ':' + token.split(':', 1)[0]
  const key = Buffer.from(hkdfSync('sha256', token, channelId, 'Dots Cloud personal ' + kind + ' v1', 32))
  const aad = Buffer.from(name + ':' + channelId)
  return {
    read() {
      const row = store.getKv(name)
      if (!row || row.channelId !== channelId) return null
      const bytes = Buffer.from(row.data, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      cipher.setAAD(aad)
      cipher.setAuthTag(bytes.subarray(12, 28))
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'))
    },
    write(data, now) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad)
      const payload = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
      const bytes = Buffer.concat([iv, cipher.getAuthTag(), payload])
      store.setKv(name, { channelId, data: bytes.toString('base64') }, now)
    },
    clear() {
      if (store.getKv(name)?.channelId === channelId) store.db.prepare('DELETE FROM kv_state WHERE key = ?').run(name)
    },
    close() { key.fill(0) },
  }
}

export function createTelegramTasks({ config, store, runner, llmClient, adapter, token, channelId, nowFn, send, online, probe, scrub,
  button, sendCard, projectUpdates, processingUpdates }) {
  const remote = config.telegramRemote
  const settings = remote?.tasks
  if (settings?.enabled !== true) return null
  const zone = settings.timeZone
  const watches = settings.watches === true && remote.web === true
  const natural = settings.naturalReminders === true ? { matches: hasReminder, propose, help: naturalHelp } : null
  const drafts = new Map()
  const storage = privateState(store, token, channelId)
  let state, fault, job, timer, closed = false
  try { wallLabel(zone, nowFn()) } catch { fault = 'Проверьте часовой пояс в настройках задач Dots Cloud.' }
  try {
    state = storage.read() ?? initialState()
    let recovered = false
    for (const task of [...state.items]) {
      if (task.status === 'checking') task.status = 'interrupted'
      if (task.status === 'uncertain' && !task.due) {
        finish(task, 'uncertain')
        recovered = true
      }
    }
    if (recovered && !fault) persist()
  } catch { fault = 'Не удалось прочитать задачи. Проверьте хранилище Dots Cloud.' }
  const projects = settings.projects?.enabled === true && !fault && createProjects({
    config, runner, llmClient, adapter, nowFn, probe, sendCard, button, scrub, projectUpdates, processingUpdates,
    online: () => !closed && !fault && online(),
    storage: privateState(store, token, channelId, 'projects'),
  })

  function persist() {
    if (closed || fault) return false
    try { storage.write(state, nowFn()); return true }
    catch {
      fault = 'Не удалось сохранить задачи. Планировщик остановлен.'
      job?.controller.abort()
      return false
    }
  }

  const allowed = task => !closed && !fault && remote.enabled === true && settings.enabled === true &&
    !runner.atc.isStopped() && (task.kind !== 'watch' || (watches && remote.web === true && settings.watches === true)) &&
    adapter.taskAccess(task.botId, task.kind === 'watch' ? task.modelId : null)

  function list(button, note = '') {
    const rows = []
    const lines = ['<b>Личные задачи</b>  ·  Dots Cloud']
    if (note) lines.unshift(html(note), '')
    if (fault) lines.push('', html(fault))
    else {
      const active = state.items.filter(t => t.due).sort((a, b) => scheduled(a) - scheduled(b))
      lines.push(html(zone) + '  ·  ' + active.length + ' из 8')
      const now = nowFn()
      const nextSlot = state.sends.length >= maxSends ? Math.min(...state.sends) + day : 0
      if (nextSlot > now) {
        const when = precise(zone, Math.ceil(nextSlot / 1000) * 1000)
        lines.push('', 'Лимит оповещений исчерпан. Отправки и проверки страниц возобновятся не раньше ' + when + '.')
      }
      if (projects) {
        lines.push('', '<b>Проект</b>  ·  ' + html(projects.summary()))
        rows.push([button('Открыть проект', { action: 'project' }, 'primary')])
      }
      if (!active.length) lines.push('', projects ? 'Напоминаний и наблюдений нет.' : 'Активных задач нет.')
      for (const task of active) {
        const limited = nextSlot > now && scheduled(task) <= now
        const status = !allowed(task) ? 'На паузе' : limited ? labels.limited : labels[task.status]
        const when = wallLabel(task.zone, scheduled(task)) + (task.zone === zone ? '' : ' ' + task.zone)
        const extras = task.kind === 'watch' ? ' · проверок ' + task.count : ''
        lines.push('', '<b>№' + task.id + '</b>  ' + html(summary(task)), html(status + extras + ' · ' + when))
        rows.push([button('Отменить №' + task.id, { action: 'task_cancel', id: task.id }, 'danger')])
      }
      const history = state.items.filter(t => !t.due).sort((a, b) => b.attempt - a.attempt).slice(0, 4)
      if (history.length) {
        lines.push('', '<b>Последние события</b>')
        for (const task of history) lines.push('№' + task.id + ' · ' + labels[task.status] + ' · ' + wallLabel(zone, task.attempt))
      }
      if (natural) lines.push('', ...naturalHelp)
      lines.push('', '<code>/remind 10м Позвонить</code>', '<code>/remind ежедневно 09:00 Проверить почту</code>',
        'Можно указать «завтра 09:00» или дату в формате ГГГГ-ММ-ДД и время.')
      if (watches) lines.push('<code>/watch https://example.org/</code> · изменения раз в 6 часов')
      lines.push('Для отмены нажмите кнопку или отправьте <code>/tasks отменить 1</code>.')
    }
    rows.push([button('Обновить', { action: 'tasks' }), button('‹ В меню', { action: 'status' })])
    return { text: lines.join('\n'), rows }
  }

  function handle({ cmd, button, view }) {
    if (fault || closed) return list(button)
    const now = nowFn()
    const { action, choice } = cmd
    if (projects && (action === 'project' || action.startsWith('project_'))) return projects.handle({ cmd, view })
    for (const [id, draft] of drafts) if (draft.expires <= now) drafts.delete(id)
    const cancel = action === 'tasks' && /^(?:отменить|cancel)\s+№?([1-9]\d{0,8})$/iu.exec(choice || '')
    if (action === 'task_cancel' || cancel) {
      const id = cancel ? Number(cancel[1]) : cmd.id
      const task = state.items.find(t => t.id === id)
      const sending = job?.sending && job.task === task
      if (!task || (!task.due && !sending)) return list(button, 'Задача уже завершена или удалена.')
      if (job?.task === task) job.controller.abort()
      finish(task, 'cancelled')
      const note = sending ? 'Дальнейшие запуски отменены. Отправленное сообщение уже могло дойти.' : 'Задача №' + id + ' отменена.'
      return list(button, persist() ? note : '')
    }
    if (action === 'task_discard') {
      drafts.delete(cmd.id)
      return list(button, cmd.en ? 'Draft discarded.' : 'Черновик удалён.')
    }
    if (action === 'task_confirm') {
      const draft = drafts.get(cmd.id)
      drafts.delete(cmd.id)
      if (!draft) return list(button, cmd.en ? 'Draft expired. Send a new request.' : 'Черновик устарел. Повторите команду.')
      const task = draft.task
      if (view.paused || task.botId !== view.botId || (task.kind === 'watch' && task.modelId !== view.modelId)
        || (draft.natural && (settings.naturalReminders !== true || settings.timeZone !== task.zone)) || !allowed(task)) {
        return list(button, 'Права или выбор изменились. Проверьте /status.')
      }
      if (task.kind === 'watch') {
        task.due = now + 5000
        task.until = now + 30 * day
      } else if (task.delay) task.due = now + task.delay
      if (task.due <= now) return list(button, 'Время уже прошло. Укажите новый срок.')
      const active = state.items.filter(t => t.due)
      if (active.length >= 8) return list(button, 'Можно создать не более восьми активных задач.')
      if (task.kind === 'watch' && active.filter(t => t.kind === 'watch').length >= 2) {
        return list(button, 'Можно следить за двумя страницами одновременно.')
      }
      if (active.some(t => t.kind === task.kind && (task.kind === 'watch' ? t.url === task.url :
        t.text === task.text && Math.abs(t.due - task.due) < 60_000))) return list(button, 'Такая задача уже есть.')
      if (state.sequence >= 999999999) return list(button, 'Достигнут предел задач.')
      Object.assign(task, { id: ++state.sequence, status: 'pending', count: 0, failures: 0 })
      state.items.push(task)
      return list(button, persist() ? (task.en ? 'Reminder created · #' : 'Создана задача №') + task.id + '.' : '')
    }
    if (!['remind', 'watch'].includes(action) || !choice) return list(button)
    if (!view.botId || view.paused) return list(button, 'Выберите активного собеседника через /bots.')
    let task
    if (action === 'watch') {
      if (!watches || !view.web?.read || !view.modelId) return list(button, 'Для наблюдения включите чтение через DeepSeek.')
      try {
        const { value } = validateWeb({ kind: 'read', value: choice })
        if (!sourceLink(value) || shouldSkipMemory(choice)) throw new Error()
        task = { kind: 'watch', zone, url: value, modelId: view.modelId }
      } catch { return list(button, 'Нужна прямая открытая ссылка HTTPS без параметров доступа и фрагментов.') }
    } else {
      task = parseReminder(choice, zone, now)
      if (!task) return list(button, 'Не удалось определить будущий срок. Проверьте дату и время.')
      if (!validNote(task.text)) return list(button, denied)
    }
    return preview(task, view, button, now)
  }

  // Only the verified private owner can submit a standalone message.
  // All other reminder-like inputs are consumed without entering chat.
  function propose(input, { view, sentAt, voice, temporary, privacy }) {
    const request = reminderIntent(input)
    const en = request?.en
    const now = nowFn()
    const reject = text => ({ text: html(text), rows: [] })
    if (temporary) return reject(en ? 'Leave the temporary chat with /carry stop, then resend.'
      : 'Для напоминания выйдите из временного диалога через /carry стоп и повторите просьбу.')
    if (!sentAt) return reject(en ? 'Send a separate text or voice message in the main chat.'
      : 'Пришлите просьбу отдельно в основном чате, текстом или голосовым, без цитат и вложений.')
    if (privacy || privateReminder(input, scrub)) return reject(en
      ? 'Nothing saved. Leave out links, secrets, commands and private messages.'
      : 'Ничего не сохранил. Уберите ссылки, секреты, команды и просьбы ничего не запоминать.')
    if (!request) return reject('Сформулируйте напоминание своими словами в отдельном сообщении.')
    if (fault) return reject(fault)
    if (closed || !view.botId || view.paused || settings.naturalReminders !== true) return reject(en
      ? 'Choose an active assistant in /bots.' : 'Выберите активного собеседника через /bots.')
    if (!Number.isSafeInteger(sentAt) || sentAt > now + 5000 || now - sentAt >= draftMs) return reject(en
      ? 'Check the time and send a fresh request.' : 'Проверьте время и отправьте просьбу заново.')
    const task = parseNaturalReminder(request, zone, sentAt)
    if (!task || task.due <= now || !validNote(task.text)) return reject(en
      ? 'No reminder set. Try one future time and a short note, like “Remind me tomorrow at 9 am to call Alex”.'
      : 'Напоминание не создано. Укажите один будущий срок и короткий текст. Например, «Напомни завтра в 09:00 позвонить Саше».')
    if (en) task.en = true
    return preview(task, view, button, now, voice ? 'voice' : 'text')
  }

  function preview(task, view, button, now, source) {
    task.botId = view.botId
    if (!allowed(task)) return list(button, 'Доступ к задаче закрыт.')
    const id = randomUUID()
    if (drafts.size >= 8) drafts.delete(drafts.keys().next().value)
    const expires = source ? Math.min(task.due, now + draftMs) : now + draftMs
    drafts.set(id, { task, expires, natural: Boolean(source) })
    const en = task.en
    const lines = source
      ? [en ? '<b>Create a reminder?</b>' : '<b>Создать напоминание?</b>', '',
        ...(source === 'voice' ? [en ? 'Check the transcription and time.' : 'Проверьте распознанный текст и время.'] : []),
        '<blockquote>' + html(task.text) + '</blockquote>', '',
        (task.kind === 'daily' ? (en ? 'Daily from ' : 'Ежедневно с ') : '') + precise(zone, task.due) + ' · ' + html(zone),
        (en ? 'Only in this chat. Confirm before ' : 'Только вам в этом чате. Подтвердите до ') + precise(zone, expires) + '.']
      : task.kind === 'watch'
      ? ['<b>Следить за изменениями?</b>', '', html(task.url), '',
        'Первая проверка через 5 секунд, затем каждые 6 часов в течение 30 дней. Сообщу только об изменениях.',
        'Адрес получит DeepSeek. До 120 проверок · до 0,09 $ из бюджета API. Модель не вызывается.']
      : ['<b>Создать напоминание?</b>', '', html(task.text), '',
        (task.kind === 'daily' ? 'Ежедневно с ' : '') + wallLabel(zone, task.due) + ' · ' + html(zone),
        task.delay ? 'Отсчёт начнётся после подтверждения.' : 'Напомню только вам в этом чате.']
    return { text: lines.join('\n'), rows: [[
      button(en ? 'Create' : 'Создать', { action: 'task_confirm', id, ...(en && { en }) }, 'success'),
      button(en ? 'Discard' : 'Отмена', { action: 'task_discard', id, ...(en && { en }) }),
    ]], ...(source && { expired: () => !drafts.has(id) || nowFn() >= expires }) }
  }

  function finish(task, status) {
    // Drop payloads as soon as the task ends. Keep only a short receipt.
    const id = task.id
    for (const field of Object.keys(task)) delete task[field]
    Object.assign(task, { id, status, attempt: nowFn() })
    const done = state.items.filter(t => !t.due).sort((a, b) => b.attempt - a.attempt)
    state.items = state.items.filter(t => t.due || done.slice(0, 4).includes(t))
  }

  function advance(task, now) {
    task.attempt = now
    task.due = task.kind === 'daily' ? nextDaily(task.zone, task.at, now)
      : task.kind === 'watch' ? now + 6 * hour : null
  }

  function stillDue(task, now) {
    if (task.kind === 'watch') {
      if (now < task.until && (task.count < 120 || task.deferred)) return true
      finish(task, 'expired')
    } else {
      const grace = task.kind === 'daily' ? 15 * 60_000 : hour
      if (now - task.due <= grace) return true
      delete task.deferred
      if (task.kind === 'daily') {
        // Skip old days, but keep the latest occurrence if it is still
        // within grace. Resolve in the original zone, including DST gaps.
        task.due = nextDaily(task.zone, task.at, now - grace - 1)
        task.attempt = now
        task.status = 'missed'
      } else finish(task, 'missed')
    }
    return persist() && Boolean(task.due) && task.due <= now
  }

  async function run(current) {
    const { task, controller } = current
    const signal = AbortSignal.any([controller.signal, runner.atc.stopSignal].filter(Boolean))
    const active = () => {
      signal.throwIfAborted()
      if (!allowed(task) || task.status === 'cancelled') throw new Error('stopped')
    }
    const authorize = () => {
      active()
      if (!online()) throw new Error('offline')
    }
    let now = nowFn()
    if (!stillDue(task, now)) return
    state.sends = state.sends.filter(time => time > now - day)
    state.checks = state.checks.filter(time => time > now - day)
    const watch = task.kind === 'watch'
    // Leave room between notifications even when several were due during downtime.
    if (now < state.cooldown || state.sends.length >= maxSends) return
    await probe(signal)
    authorize()
    now = nowFn()
    if (!stillDue(task, now)) return
    const due = task.due
    let content
    if (watch && !task.deferred) {
      if (state.checks.length >= 8) {
        task.status = 'limited'
        task.due = state.checks[0] + day
        persist()
        return
      }
      authorize()
      advance(task, now)
      task.status = 'checking'
      task.count++
      state.checks.push(now)
      if (!persist()) return
      try {
        const [result] = await llmClient.lookupRemote({
          routeId: task.modelId, web: { kind: 'read', value: task.url }, signal, summarize: false,
          authorize: active, beforeSend() {
            authorize()
            if (nowFn() >= task.until) throw new Error('expired')
          },
        })
        active()
        if (nowFn() >= task.until) throw new Error('expired')
        if (!result?.excerpt || result.url !== task.url) throw new Error('web')
        const digest = createHash('sha256').update(result.excerpt).digest('hex')
        const previous = task.digest
        task.digest = digest
        task.failures = 0
        if (!previous || previous === digest) {
          task.status = previous ? 'stable' : 'baseline'
          persist()
          return
        }
        if (!online()) {
          // A paid lookup already completed. Save the new digest and wait
          // for queued cancellations before attempting the first send.
          task.status = 'offline'
          task.deferred = { at: nowFn(), retries: 0 }
          persist()
          return
        }
      } catch (error) {
        if (closed || task.status === 'cancelled') return
        if (nowFn() >= task.until) finish(task, 'expired')
        else if (signal.aborted || !online() || !allowed(task)) task.status = 'interrupted'
        else if (error?.code === 'budget') task.status = 'limited'
        else if (++task.failures >= 3) finish(task, 'halted')
        else task.status = 'failed'
        persist()
        return
      }
    }
    if (watch) {
      // Reconstruct a rejected notification from the existing watch. Its
      // digest, paid check count and next scheduled read must not change.
      const target = sourceLink(task.url)
      if (!target) { finish(task, 'halted'); persist(); return }
      content = '<b>На странице есть изменения</b>\n\n<a href="' + html(target.href) + '">' + html(target.hostname)
        + '</a>\nИзменился открытый текст страницы. Проверьте первоисточник.'
    } else {
      content = (task.en ? '<b>Reminder</b>' : '<b>Напоминание</b>') + '\n\n' + html(task.text) + '\n\n<i>'
        + wallLabel(task.zone, due) + ' · ' + html(task.zone) + '</i>'
    }
    // Telegram has no idempotency key on sendMessage. Commit the occurrence
    // first. Never retry a delivery that may already have reached the owner.
    authorize()
    const retries = task.deferred?.retries || 0
    delete task.deferred
    if (!watch) advance(task, now)
    task.status = 'uncertain'
    state.sends.push(nowFn())
    state.cooldown = nowFn() + 10_000
    if (!persist()) return
    current.sending = true
    try {
      authorize()
      const receipt = await send(content + '\n\n№' + task.id + ' · /tasks', signal)
      if (!Number.isSafeInteger(receipt?.message_id) || receipt.message_id <= 0) throw new Error('receipt')
      active()
      task.status = watch ? 'changed' : 'sent'
    } catch (error) {
      if (closed || task.status === 'cancelled') return
      if (error?.code === 'rate' && error.retrySeconds > 0) {
        state.cooldown = nowFn() + Math.max(10, error.retrySeconds) * 1000
        state.sends.pop()
        task.status = 'rejected'
        if (retries < 2) {
          if (!watch) task.due = due
          task.status = 'deferred'
          task.deferred = { at: state.cooldown, retries: retries + 1 }
        }
      }
    }
    if (!task.due) finish(task, task.status)
    persist()
  }

  async function reminders() {
    for (const [id, draft] of drafts) if (draft.expires <= nowFn()) drafts.delete(id)
    if (closed || fault || job || !online() || runner.atc.isStopped()) return
    const now = nowFn()
    const task = state.items.filter(t => t.due && scheduled(t) <= now && allowed(t))
      .sort((a, b) => scheduled(a) - scheduled(b))[0]
    if (!task) return
    job = { task, controller: new AbortController(), sending: false }
    try { await run(job) }
    catch { /* A revoked permission must not result in a new transmission. */ }
    finally { job = null }
  }

  async function tick() {
    await Promise.all([reminders(), projects && projects.tick()])
  }

  function suspend() {
    clearInterval(timer)
    timer = null
    job?.controller.abort()
    projects?.suspend?.()
  }

  return {
    handle, tick, watches, natural, projects: Boolean(projects), suspend,
    checkHandoff: view => closed || fault || !projects ? 'Проекты сейчас недоступны.' : projects.checkHandoff(view),
    discussion: projects && projects.discussion,
    beforeEdit: projects?.beforeEdit,
    stop(args) {
      const card = handle(args)
      if (closed || fault || (args.cmd.action.startsWith('project') && projects?.failed())) {
        throw Object.assign(new Error('storage'), { code: 'storage' })
      }
      return { ...card, projectEnded: args.cmd.action.startsWith('project') && !projects.active() }
    },
    start() {
      if (!closed && !fault && !timer) {
        timer = setInterval(() => { void tick().catch(() => {}) }, 2000)
        timer.unref?.()
      }
    },
    close(revoke = false) {
      if (closed) return
      closed = true
      suspend()
      drafts.clear()
      try { if (revoke) storage.clear() } finally {
        storage.close()
        if (projects) projects.close(revoke)
      }
    },
  }
}
