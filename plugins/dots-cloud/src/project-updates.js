// An optional view of an already authorized project, never a work queue.
// Only the message number is durable, inside the encrypted project. Timers,
// edit failures and Telegram receipts cannot advance or repeat a paid step.
const valid = id => Number.isSafeInteger(id) && id > 0
const running = p => ['working', 'queue'].includes(p.status)
const done = {
  result: 'Итог отправлен отдельным сообщением.',
  question: 'Рецензия готова. Выберите формат в отдельном сообщении.',
  uncertain: 'Нет подтверждения доставки. Откройте /project и проверьте результат без нового запроса.',
  interrupted: 'Этап прерван. Перед повтором откройте /project.',
  paused: 'Проект на паузе. Продолжить можно через /project.',
  failed: 'Работа остановлена. Подробности в /project.',
}

export function projectBoard({ updates, now, current, save, allowed, render }) {
  const pending = new Map()
  let previous, next = 0, workingSince, retried, controller = new AbortController()

  function edit(id, build, terminal = false) {
    // At most one edit on the wire per message. A foreground action waits
    // for the active write only, bounded by the transport's short deadline.
    const signal = controller.signal
    const work = Promise.resolve(pending.get(id)).then(async () => {
      if (signal.aborted) return
      const card = build()
      if (card) {
        await updates.edit(id, card, signal)
        if (terminal && !signal.aborted) detach(id)
      }
    }).catch(error => {
      if (signal.aborted || current()?.board !== id) return
      previous = null
      next = now() + 6000
      if (['request', 'blocked'].includes(error?.code) || (terminal && retried === id)) detach(id)
      else if (terminal) retried = id
    }).finally(() => { if (pending.get(id) === work) pending.delete(id) })
    pending.set(id, work)
  }
  function detach(id) {
    const p = current()
    if (p?.board === id) {
      delete p.board
      save()
    }
    return pending.get(id)
  }
  function retire(id, text) {
    if (valid(id) && updates) edit(id, () => ({ text: '<b>Проект</b> · ' + text, rows: [] }))
  }
  function observe(p, id) {
    if (!updates || !valid(id) || current() !== p) return
    if (p.board !== id) retire(p.board, 'Ход работы теперь на новой карточке. Открыть — /project.')
    p.board = id
    // The just-confirmed plan already shows which step is next.
    previous = p.status === 'queue' ? { stage: 'queue:' + p.step, at: now() } : null
    retried = null
    next = now() + 1800
  }
  function sync() {
    const p = current()
    if (!updates || !valid(p?.board) || pending.has(p.board) || !updates.ready()) return
    const id = p.board
    if (p.alert || ['arming', 'notice', 'sending'].includes(p.status)) return
    if (!running(p) || !allowed(p)) {
      if (retried === id && now() < next) return
      const state = done[p.status] || 'Проверьте доступ через /project.'
      edit(id, () => current()?.board === id && { text: '<b>Проект</b> · ' + state, rows: [] }, true)
      return
    }
    const at = now()
    if (at < next) return
    const stage = p.status + ':' + p.step
    if (previous?.stage !== stage) workingSince = at
    if (previous?.stage === stage && (p.status !== 'working' || at - previous.at < 12000)) return
    const seconds = Math.floor((at - workingSince) / 1000)
    previous = { stage, at }
    next = at + 1800
    edit(id, () => {
      if (current() === p && p.board === id && allowed(p) && p.status + ':' + p.step === stage) {
        return render(p, { seconds })
      }
    })
  }
  return {
    sync, observe, retire, detach,
    suspend() { controller.abort(); controller = new AbortController(); previous = null },
  }
}
