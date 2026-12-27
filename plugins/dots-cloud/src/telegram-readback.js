import { readbackText } from './cloud-readback.js'

// This one-shot capability belongs to a confirmed, ordinary answer. The
// previous body and all control state are deliberately absent after restart.
export function telegramReadback({ synthesize, ownerId, now, ready, send, notice, recording, retire,
  timeoutMs = 45_000, ttlMs = 300_000, cleanupDelayMs = 1200 }) {
  let slot, timer, active
  const stale = en => en
    ? 'No recent reply to read. Ask a regular question and use /listen once within 5 minutes.'
    : 'Нет свежего ответа для озвучки. Задайте обычный вопрос и отправьте /listen один раз в течение 5 минут.'
  const valid = item => {
    try {
      return !!item && ready() && now() >= item.since && now() < item.until && item.check(ownerId) === true
    } catch { return false }
  }
  // Revoke locally now. Edit just the old keyboard once, after a quiet
  // interval. A burst can discard cosmetic work, never an answer or upload.
  const pending = []
  let cleanup, editing = false, disposed = false
  function afterDelivery() {
    clearTimeout(cleanup)
    if (disposed || editing || !pending.length) return
    cleanup = setTimeout(async () => {
      if (active || !ready()) return // The next delivery will resume cleanup.
      const edit = pending.shift()
      editing = true
      try { await edit() } catch { /* deleted, changed or no longer reachable */ }
      finally { editing = false; afterDelivery() }
    }, cleanupDelayMs)
    cleanup.unref?.()
  }
  function detach() {
    const item = slot
    slot = undefined
    const edit = item && retire?.(item.messageId)
    if (edit && !disposed) {
      if (pending.length >= 4) pending.shift()
      pending.push(edit)
      afterDelivery()
    }
    return item
  }
  const clear = () => {
    clearTimeout(timer)
    detach()
    active?.controller.abort()
  }

  async function run(item, job, en) {
    const { controller } = job
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([controller.signal, deadline, item.stop].filter(Boolean))
    let sending = false
    try {
      signal.throwIfAborted()
      recording(signal)
      const bytes = await synthesize(item.text, signal)
      signal.throwIfAborted()
      if (!valid(item)) throw new Error()
      const form = new FormData()
      form.set('chat_id', ownerId)
      form.set('protect_content', 'true')
      form.set('disable_notification', 'true')
      // Never let Telegram deliver without the original answer.
      form.set('reply_parameters', JSON.stringify({ message_id: item.messageId, allow_sending_without_reply: false }))
      if (item.excerpt) form.set('caption', en ? 'Beginning of the reply · up to 1,200 characters'
        : 'Начало ответа · до 1 200 знаков')
      form.set('voice', new Blob([bytes], { type: 'audio/ogg' }), 'reply.ogg')
      sending = true
      await send(form, signal, () => { if (!valid(item)) throw new Error() })
    } catch {
      if (controller.signal.aborted || item.stop?.aborted || !ready()) return
      const message = sending
        ? en ? 'Voice delivery unconfirmed. No retry.' : 'Доставка голосового не подтверждена. Повтора не будет.'
        : deadline.aborted ? en ? 'Speech timed out.' : 'Озвучка заняла слишком много времени.'
        : !valid(item) ? stale(en) : en ? 'Speech unavailable. Your reply is still in the chat.'
          : 'Не удалось озвучить ответ. Текст остался в чате.'
      await notice(message, controller.signal)
    }
  }

  return {
    clear, afterDelivery,
    get busy() { return Boolean(active && !active.controller.signal.aborted) },
    async dispose() {
      disposed = true
      pending.length = 0
      clearTimeout(cleanup)
      clear()
      await active?.done
    },
    prepare(result, en) {
      if (result?.saved === false || result?.noRestore || result?.sources || !result?.readback) return
      const speech = readbackText(result.text)
      if (!speech) return
      return {
        ...speech, ...result.readback,
        label: speech.excerpt ? en ? 'Listen to excerpt · 5 min' : 'Слушать начало · 5 мин'
          : en ? 'Listen · 5 min' : 'Слушать · 5 мин',
      }
    },
    remember(item, messageId) {
      clear()
      const since = now()
      slot = { ...item, messageId, since, until: since + ttlMs }
      timer = setTimeout(clear, ttlMs)
      timer.unref?.()
    },
    // Never queue a voice request or re-issue an ambiguous sendVoice.
    request({ en, buttonId, date, messageId }) {
      if (this.busy) return en ? 'Recording… /stop to cancel.' : 'Озвучиваю… Для отмены — /stop.'
      if (!valid(slot)) { clear(); return stale(en) }
      if (buttonId ? slot.messageId !== buttonId
        : messageId <= slot.messageId || date < Math.floor(slot.since / 1000)) return stale(en)
      const item = detach()
      const job = active = { controller: new AbortController() }
      job.done = run(item, job, en).catch(() => {}).finally(() => {
        if (active !== job) return
        active = undefined
        if (!slot) clearTimeout(timer)
        afterDelivery()
      })
    },
  }
}
