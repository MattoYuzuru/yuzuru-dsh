// Durable, single-owner Dots Cloud projects. Each network operation is fenced
// by an encrypted write. Unknown results require a fresh owner decision.
import { randomUUID } from 'node:crypto'
import { beforeAbort } from './http-utils.js'
import { discussionText, intro, preview, progress, startAvailability, summary, unavailable } from './project-cards.js'
import { parseAssignment, parseHandoff, messagesFor, quote, orderFor, preparePart, readFee, maxCalls } from './project-plan.js'
import { projectCommand } from './remote-shared/carry.js'
import { projectBoard } from './project-updates.js'

const day = 86_400_000
const windowMs = 10 * 60_000
const invalid = 'Проверьте выбранную модель и бюджет. Нужен персональный API DeepSeek Flash или Pro.'
const expired = 'Карточка устарела. Используйте текущие кнопки.'
const failed = 'Не удалось прочитать или сохранить проект. Работа остановлена. Проверьте хранилище Dots Cloud.'
const elapsed = 'Срок проекта истёк. Материалы удалены. Сообщения, которые успели прийти, остались в Telegram.'
const remaining = p => orderFor(p).filter(step => step !== 'source' && !p.parts[step]).length
const hasRoom = p => p.calls + remaining(p) <= maxCalls
const needsFormat = p => p.checkpoint && p.step === 'final'

function interrupted(p, reason) {
  if (p.step === 'source') Object.assign(p, { status: 'failed', reason: 'source' })
  else if (!hasRoom(p)) Object.assign(p, { status: 'failed', reason: 'limited' })
  else Object.assign(p, { status: 'interrupted', reason })
}

export function createProjects({ config, storage, runner, llmClient, adapter, nowFn, online, probe, sendCard, button, scrub,
  projectUpdates, processingUpdates }) {
  const remote = config.telegramRemote
  const settings = remote.tasks.projects
  const owner = remote.ownerId
  const enabled = () => remote.enabled === true && remote.ownerId === owner && remote.tasks?.enabled === true &&
    remote.tasks.projects === settings && settings.enabled === true
  const canRead = () => settings.read === true && remote.web === true
  let data, draft, job, fault = false, closed = false
  const board = projectBoard({ updates: projectUpdates, now: nowFn, save, allowed, render: card,
    current: () => !closed && !fault && data?.active })
  function save() {
    if (closed || fault) return false
    try { storage.write(data, nowFn()); return true }
    catch {
      fault = true
      job?.controller.abort()
      return false
    }
  }
  function finish() {
    board.retire(data.active?.board, data.expired ? 'Срок проекта истёк.'
      : data.active?.status === 'result' ? 'Проект завершён.' : 'Проект остановлен.')
    data.active = null
    job?.controller.abort()
    save()
  }
  function clean() {
    if (closed || fault) return
    const now = nowFn()
    if (draft && (draft.expires <= now || draft.created > now)) draft = null
    const p = data.active
    if (p && (p.until <= now || p.created > now + 5000)) {
      data.expired = true
      finish()
    } else if (p?.status === 'notice' && p.window <= now) {
      Object.assign(p, { status: 'uncertain', deliveryDeferred: true })
      save()
    }
  }
  try {
    data = storage.read() ?? { active: null, starts: [] }
    clean()
    const p = data.active
    if (p?.status === 'queue' && needsFormat(p)) {
      // Older versions could queue a final after an interrupted review
      // notification. Ask again when no format approval was recorded.
      p.status = 'question'
      p.rev++
      save()
    } else if (p && ['arming', 'working', 'sending'].includes(p.status)) {
      if (p.status === 'arming') Object.assign(p, { status: 'paused', reason: 'noReceipt' })
      if (p.status === 'working') interrupted(p, 'restart')
      if (p.status === 'sending') p.status = 'uncertain'
      save()
    }
  } catch { fault = true }

  function allowed(p) {
    if (closed || fault || !enabled() || runner.atc.isStopped() || !adapter.taskAccess(p.botId, p.url ? p.modelId : null) ||
      !remote.routeIds?.includes(p.modelId) || (p.url && !canRead()) || !Number.isFinite(settings.maxUsd) ||
      settings.maxUsd > 0.25 || p.quote.total > Math.floor(settings.maxUsd * 1e6)) return false
    if (p.reference !== undefined) {
      try { projectCommand(p.goal, p.reference, scrub) } catch { return false }
    }
    const current = llmClient.routes.filter(r => r.id === p.modelId)
    return current.length === 1 && JSON.stringify(quote(current[0], p.url)) === JSON.stringify(p.quote)
  }
  function payable(p, units) {
    return allowed(p) && llmClient.selectRoutes({ remote: true }).some(r => r.id === p.modelId) &&
      llmClient.spentCashTodayUsd + units / 1e6 <= llmClient.dailyCashBudgetUsd
  }
  function selected(view, p) {
    return !view.paused && view.botId === p.botId && view.modelId === p.modelId
  }
  function quota(now = nowFn()) {
    const limit = settings.maxStartsPerDay === undefined ? 3 : settings.maxStartsPerDay
    // The rolling window is independent of the current configured count.
    // Never truncate to a lower limit on restart, cancellation or acceptance.
    const times = data.starts.filter(time => time > now - day).sort((a, b) => a - b)
    return { times, ...startAvailability(limit, times, remote.tasks.timeZone) }
  }
  function card(p, extra) {
    return progress(p, button, { ...extra, starts: quota().text })
  }
  function show(note, extra) {
    if (closed || fault) return intro(button, false, failed)
    if (data.active && !allowed(data.active)) return unavailable(data.active, button)
    const p = data.active
    if (!p) return intro(button, canRead(), note || (data.expired ? elapsed : ''), quota().text)
    const view = card(p, { note, ...extra })
    if (!extra?.part && !note && ['queue', 'working', 'notice'].includes(p.status)) {
      const rev = p.rev
      view.observe = id => {
        if (closed || fault || p !== data.active || p.rev !== rev) return
        board.observe(p, id)
        save()
      }
    }
    return view
  }
  function nextCost(p) { return p.step === 'source' ? readFee : p.quote.perCall }

  function offer(view, task) {
    if (!view.botId || !view.modelId || view.paused) return { error: invalid }
    const route = llmClient.selectRoutes({ remote: true }).find(r => r.id === view.modelId)
    const pricing = quote(route, task.url)
    if (!pricing) return { error: invalid }
    const proposal = { ...task, botId: view.botId, modelId: view.modelId, quote: pricing }
    if (!payable(proposal, pricing.total)) {
      return { error: 'Смета превышает лимит проекта или дневной остаток. Проверьте настройки доступа и бюджета.' }
    }
    return { proposal }
  }

  // A desktop project never includes a URL. Check its full quote without
  // opening the file, replacing a draft, reserving cash or starting a job.
  function checkHandoff(view) {
    clean()
    if (closed || fault || !enabled()) return failed
    if (data.active) return 'Сначала завершите текущий проект через /project.'
    if (draft) return 'В /project уже есть план. Запустите его или отмените.'
    if (!quota().available) return 'Новый запуск недоступен. Проверьте лимит в /project.'
    return offer(view, {}).error
  }

  // Publication of the start/resume receipt is part of consent. If the owner
  // might have missed it, neither a restart nor a timer can start charging.
  function arm(p) {
    p.status = 'arming'
    p.rev++
    p.reason = null
    p.alert = false
    if (!save()) return show()
    const rev = p.rev
    return {
      ...show('', { publishing: true }),
      receipt(ok, messageId) {
        if (closed || fault || data.active !== p || p.rev !== rev || p.status !== 'arming') return
        const now = nowFn()
        p.window = Math.min(now + windowMs, p.until)
        p.next = now + 4000
        if (ok) {
          p.status = p.step ? 'queue' : 'notice'
          board.observe(p, messageId)
        }
        else Object.assign(p, { status: 'paused', reason: 'noReceipt' })
        save()
      },
    }
  }
  function handle({ cmd, view }) {
    clean()
    if (closed || fault || !enabled()) return show()
    const now = nowFn()
    const p = data.active
    const { action, choice } = cmd
    if (action === 'project' && !choice) {
      const starts = quota(now)
      return draft && !p && starts.available && allowed(draft) ? preview(draft, button, starts.text) : show()
    }
    if (action === 'project' && /^(?:стоп|stop|отмена)$/iu.test(choice)) {
      draft = null
      if (p) finish()
      return show('Проект остановлен. Новых запросов не будет. Уже отправленный запрос может быть оплачен.')
    }
    if (action === 'project' || action === 'project_from') {
      if (p) return show('Сначала завершите текущий проект или отправьте /project стоп.')
      draft = null
      const starts = quota(now)
      if (!starts.available) return show()
      const task = action === 'project_from' ? parseHandoff(choice, scrub) : parseAssignment(choice, canRead())
      if (task.error) return show(task.error)
      const { proposal, error } = offer(view, task)
      if (error) return show(error)
      draft = {
        ...proposal, id: randomUUID(), rev: 0, zone: remote.tasks.timeZone, created: now, expires: now + 180_000,
        calls: 0, used: 0, priced: 0, estimate: 0, parts: {}, format: 'long',
      }
      return preview(draft, button, starts.text)
    }
    if (action === 'project_confirm' || action === 'project_discard') {
      if (!draft || p || cmd.id !== draft.id) return show(expired)
      const next = draft
      draft = null
      if (action === 'project_discard') return show('План удалён. Запросов к модели не было.')
      if (!selected(view, next) || !payable(next, next.quote.total)) return show(invalid)
      const starts = quota(now)
      if (!starts.available) return show()
      data.starts = [...starts.times, now]
      delete data.expired
      data.active = Object.assign(next, {
        step: orderFor(next)[0], created: now, until: now + day, checkpoint: cmd.checkpoint === true,
      })
      return arm(next)
    }
    if (!p || cmd.id !== p.id || cmd.rev !== p.rev) return show(expired)
    if (action !== 'project_stop' && !allowed(p)) return show()
    if (action === 'project_refresh') return show()
    if (action === 'project_part' && Object.hasOwn(p.parts, cmd.part) && p.status !== 'uncertain') {
      return show('', { part: cmd.part, page: cmd.page })
    }
    if (action === 'project_stop' || (action === 'project_accept' && p.status === 'result')) {
      finish()
      return show(action === 'project_stop'
        ? 'Остановлено. Отправленный запрос мог быть оплачен. Материалы проекта удалены из Dots.'
        : 'Проект принят. Материалы удалены из Dots, результат остался в Telegram.')
    }
    if (action === 'project_pause' && ['queue', 'working', 'notice'].includes(p.status)) {
      if (p.status === 'working') interrupted(p, 'failure')
      else p.status = 'paused'
      p.rev++
      job?.controller.abort()
      save()
      return show()
    }
    if (action === 'project_reveal' && p.status === 'uncertain') {
      p.status = p.target
      delete p.deliveryDeferred
      p.rev++
      save()
      return show()
    }
    const resume = action === 'project_resume' && ['paused', 'interrupted'].includes(p.status)
    const format = action === 'project_format' && p.status === 'question' && ['short', 'long'].includes(cmd.format)
    const revise = action === 'project_revise' && p.status === 'result' && p.calls < maxCalls && !p.revision
    if (!resume && !format && !revise) return show(expired)
    if (resume && needsFormat(p)) {
      // Resuming a paused notification is not consent to pay for the final.
      p.status = 'question'
      p.rev++
      save()
      return show()
    }
    if (p.step || revise) {
      if (!payable(p, nextCost(p))) return show('Проверьте доступ к модели и остаток дневного бюджета.')
      if (!selected(view, p)) return show('Сначала верните исходного собеседника и модель проекта через /bots и /model.')
    }
    if (format) {
      p.format = cmd.format
      p.checkpoint = false
    }
    if (revise) {
      p.revision = true
      p.step = 'revise'
      p.format = p.format === 'short' ? 'long' : 'short'
    }
    return arm(p)
  }

  async function run(p, current) {
    const { controller } = current
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(70_000, p.until - nowFn(), p.window - nowFn())))
    const signal = AbortSignal.any([controller.signal, timeout, runner.atc.stopSignal].filter(Boolean))
    let waitForUpdates = false
    const valid = () => !closed && !fault && p === data.active && p.rev === current.rev
    const authorize = () => {
      signal.throwIfAborted()
      if (!valid() || nowFn() >= p.until || nowFn() >= p.window || !allowed(p)) throw new Error('stopped')
    }
    try {
      await beforeAbort(signal, () => probe(signal))
      authorize()
      if (!online()) return
      if ((p.alert || p.status === 'notice') && projectUpdates && !projectUpdates.ready()) return
      if (p.alert) {
        // A provider error also needs to reach the owner. Commit the one
        // notification before transmission. The /project card stays usable
        // even when Telegram is unavailable or never returns a receipt.
        p.alert = false
        if (!save()) return
        await beforeAbort(signal, () => {
          authorize()
          return sendCard(card(p), signal)
        }).catch(() => {})
        return
      }
      if (p.status === 'notice') {
        // The running card and its late Stop clicks must not be able to
        // discard a result once its separate delivery is underway.
        current.rev = ++p.rev
        p.status = 'sending'
        if (!save()) return
        const notice = card({ ...p, status: p.target })
        const id = await beforeAbort(signal, () => {
          authorize()
          return sendCard(notice, signal)
        })
        authorize()
        if (!Number.isSafeInteger(id) || id < 1) throw new Error('receipt')
        p.status = p.target
        save()
        return
      }
      const cost = nextCost(p)
      if (!hasRoom(p) || p.used + cost > p.quote.total || !payable(p, cost)) {
        Object.assign(p, { status: 'paused', reason: 'access' })
        save()
        return
      }
      const reading = p.step === 'source'
      const messages = reading ? null : messagesFor(p)
      let estimate
      const value = await beforeAbort(signal, async () => {
        authorize()
        // A foreground turn can drain the budget while this step waits.
        // Fence the attempt inside the shared queue, before any reservation
        // or network access. A queued step has not yet spent an attempt.
        const request = { routeId: p.modelId, signal, authorize, beforeSend() {
          // A normal owner update closes the dispatch gate briefly. Leave
          // this unpaid step queued until stops in the batch have drained.
          if (!online()) {
            waitForUpdates = processingUpdates?.() === true
            throw new Error('offline')
          }
          if (!payable(p, cost)) throw new Error('access')
          p.used += cost
          if (!reading) p.calls++
          p.status = 'working'
          if (!save()) throw new Error('storage')
          board.sync()
        } }
        if (reading) {
          const [source] = await llmClient.lookupRemote({
            ...request, web: { kind: 'read', value: p.url }, summarize: false,
          })
          return source?.url === p.url && source.excerpt
        }
        const { maxInput, maxTokens } = p.quote
        return llmClient.completeRemote({
          ...request, messages, effort: 'none',
          project: { maxInput, maxTokens, maxUsd: cost / 1e6, recordEstimate: usd => { estimate = usd } },
        })
      })
      authorize()
      const part = preparePart(p.step, value)
      if (!part) throw new Error('empty')
      if (!reading && Number.isFinite(estimate) && Number.isFinite(p.estimate)) {
        p.estimate += estimate
        p.priced++
      }
      p.parts[p.step] = part
      const order = orderFor(p)
      p.step = order[order.indexOf(p.step) + 1] ?? null
      p.next = nowFn() + 2000
      if (!p.step || needsFormat(p)) {
        p.status = 'notice'
        p.target = p.step ? 'question' : 'result'
        p.noticeRetries = 0
      } else p.status = 'queue'
      save()
    } catch (error) {
      if (!valid() || waitForUpdates) return
      if (p.status === 'sending') {
        // Only an explicit rejection may repeat the notification. Unknown
        // outcomes still require the owner to open the saved copy.
        if (error?.code === 'rate' && error.retrySeconds > 0 && (p.noticeRetries || 0) < 2) {
          p.noticeRetries = (p.noticeRetries || 0) + 1
          p.next = nowFn() + error.retrySeconds * 1000
          p.status = 'notice'
        } else p.status = 'uncertain'
      } else if (p.status === 'working') {
        if (error?.code === 'project_usage') Object.assign(p, { status: 'failed', reason: 'usage' })
        else interrupted(p, 'failure')
        p.alert = !signal.aborted && online() && allowed(p)
        p.next = nowFn() + 2000
      } else if (p.alert) p.alert = false
      else Object.assign(p, { status: 'paused', reason: 'access' })
      save()
    }
  }

  async function tick() {
    clean()
    if (closed || fault || !online()) return
    const p = data.active
    if (!p) return
    if (job || (!p.alert && !['queue', 'notice'].includes(p.status)) || p.next > nowFn()) return board.sync()
    if (p.window <= nowFn() || !allowed(p)) {
      if (p.alert) p.alert = false
      else Object.assign(p, { status: 'paused', reason: p.window <= nowFn() ? 'timeout' : 'access' })
      save()
      return board.sync()
    }
    if ((p.alert || p.status === 'notice') && projectUpdates && !projectUpdates.ready()) return
    job = { controller: new AbortController(), rev: p.rev }
    try { await run(p, job) } finally { job = null; if (online()) board.sync() }
  }
  const suspend = () => { job?.controller.abort(); board.suspend() }
  return {
    handle, tick, suspend, checkHandoff, beforeEdit: board.detach,
    failed: () => closed || fault,
    active: () => Boolean(data?.active),
    discussion(cmd, view, scrub) {
      clean()
      const p = data?.active
      if (!p || p.id !== cmd.id || p.rev !== cmd.rev || p.status !== 'result' || !allowed(p)) {
        return { error: 'Срок или доступ изменились. Откройте /project заново.' }
      }
      if (!selected(view, p)) return { error: 'Сначала верните исходного собеседника и модель проекта через /bots и /model.' }
      const text = discussionText(p, cmd.page, scrub)
      if (!text) return { error: 'Не удалось перенести итог. Проверьте размер, ссылки, контакты и закрытые данные.' }
      return { text, until: p.until }
    },
    summary() {
      clean()
      if (closed || fault) return failed
      if (!data.active) return (data.expired ? 'Срок истёк · материалы удалены\n' : '') + quota().text
      return !allowed(data.active) ? 'На паузе' : summary(data.active)
    },
    close(revoke) {
      closed = true
      suspend()
      draft = null
      data = null
      try { if (revoke) storage.clear() } finally { storage.close() }
    },
  }
}
