import { html, clip } from './remote-shared/panels.js'
import { carryText, projectText } from './remote-shared/carry.js'
import { shouldSkipMemory } from './memory-choices.js'
import { wallLabel } from './reminder-time.js'
import { stages, orderFor, maxCalls, readFee } from './project-plan.js'

const usd = amount => (amount / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',') + ' $'
const label = {
  arming: 'Подтверждаю запуск', queue: 'В работе', working: 'В работе',
  paused: 'На паузе', interrupted: 'Нужен ручной повтор', failed: 'Работа остановлена',
  notice: 'Отправлю результат этапа', sending: 'Доставляю', uncertain: 'Доставка не подтверждена',
  question: 'Нужен ваш выбор', result: 'Жду приёмки',
}
const reason = {
  restart: 'Ответ на запрос не сохранился. Он мог быть оплачен. Автоматического повтора не будет.',
  noReceipt: 'Telegram не подтвердил запуск. Платная работа не началась.',
  access: 'Проверьте доступ, модель и остаток дневного бюджета.',
  timeout: 'Время работы истекло. Продолжение начнёт новое окно до 10 минут в пределах той же сметы.',
  source: 'Прочитать страницу не удалось. Повторное чтение выходит за пределы плана.',
  limited: 'Не осталось запросов на повтор. Сохранил доступные этапы.',
  usage: 'Провайдер сообщил непредвиденный расход. Проверьте личный кабинет DeepSeek.',
  failure: 'Этап прерван. Возможна оплата запроса. Для повтора нужен ваш выбор.',
}
export const summary = p => p ? label[p.status] + ' · ' + clip(p.goal, 50) : 'Можно начать'

export function startAvailability(limit, times, zone) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    return { available: false, text: 'Новые запуски закрыты. Проверьте maxStartsPerDay на сервере. Нужно целое число от 1 до 20.' }
  }
  const left = limit - times.length
  let text = 'Осталось запусков за 24 часа · ' + Math.max(0, left) + ' из ' + limit
  if (left <= 0) {
    // A reduced limit may require more than one earlier start to age out.
    // Round up to seconds so the displayed instant is never too early.
    const at = Math.ceil((times[times.length - limit] + 86_400_000) / 1000) * 1000
    const seconds = String(new Date(at).getUTCSeconds()).padStart(2, '0')
    text += '\nЛимит исчерпан. Следующий запуск с ' + wallLabel(zone, at) + ':' + seconds + ' ' + zone + '.'
  }
  return { available: left > 0, text }
}

export function unavailable(p, button) {
  return {
    text: '<b>Проект на паузе</b>\n\nПроверьте разрешения собеседника и исходную модель. Содержимое временно скрыто.',
    rows: [
      [button('Обновить', { action: 'project' }), button('‹ Задачи', { action: 'tasks' })],
      [button('Остановить', { action: 'project_stop', id: p.id, rev: p.rev }, 'danger')],
    ],
  }
}

function model(p) {
  return '<code>' + html(p.quote.model) + '</code> · API DeepSeek · без рассуждения'
}

function steps(p) {
  return orderFor(p).map((key, index) => {
    const mark = p.parts[key] ? '✓' : key === p.step ? '›' : String(index + 1) + '.'
    return mark + '  ' + stages[key]
  })
}
const activity = {
  source: 'Читаю страницу', draft: 'Готовлю черновик', review: 'Проверяю факты и расчёты',
  final: 'Собираю итог', revise: 'Дорабатываю итог',
}

export function preview(p, button, starts) {
  const confirm = checkpoint => ({ action: 'project_confirm', id: p.id, checkpoint })
  return {
    text: [
      '<b>План проекта</b>  ·  Dots Cloud', '', html(p.goal),
      ...(p.reference ? ['', '<b>Фрагмент из Dots</b> · только для справки', '<blockquote>' + html(p.reference) + '</blockquote>'] : []),
      ...(p.url ? ['', 'Один раз передам адрес в DeepSeek Fetch', html(p.url)] : []),
      '', ...steps(p), '', model(p), '<b>Лимит на весь проект · ' + usd(p.quote.total) + '</b>',
      'Оплата по использованию. Фактическая сумма будет в кабинете DeepSeek.',
      'Три запроса и один запасной на доработку или ручной повтор. Проверяет та же модель в отдельном запросе.',
      'До 10 минут работы. Перед каждым этапом возможна задержка в несколько секунд.',
      'Сохраню материалы на сервере до приёмки, максимум на сутки. В историю чата Dots они не попадут.',
      '', html(starts), 'Можно остановиться перед итогом и выбрать формат. Подтвердите за три минуты.',
    ].join('\n'),
    rows: [
      [button('Запустить до приёмки', confirm(false), 'success')],
      [button('С паузой перед итогом', confirm(true))],
      [button('Отмена', { action: 'project_discard', id: p.id })],
    ],
  }
}

export function intro(button, read, note, starts) {
  return {
    text: [
      ...(note ? [html(note), ''] : []),
      '<b>Проект</b>  ·  Dots Cloud', '',
      'Пришлите задачу и исходные данные в одном сообщении. Я покажу план и предел расходов до запуска.',
      '', '<code>/project Проверь смету на 20 комплектов по 350 ₽ с доставкой 900 ₽ и резервом 10 % от суммы с доставкой.</code>',
      ...(read ? ['', '<code>/project https://example.org/ Для чего нужен этот сайт?</code>'] : []),
      '', 'Только указанные материалы. Без доступа к компьютеру и другим чатам.',
      'До 2 800 знаков. Один проект одновременно. Управление через /project и /tasks.',
      ...(starts ? ['', html(starts)] : []),
    ].join('\n'),
    rows: [[button('Модель', { action: 'model' }), button('‹ Задачи', { action: 'tasks' })]],
  }
}

function pages(value) {
  const out = []
  let text = value
  while (text.length > 2550) {
    let n = text.lastIndexOf('\n', 2550)
    if (n < 1700) n = 2550
    if (/[\uD800-\uDBFF]/.test(text[n - 1])) n--
    out.push(text.slice(0, n))
    text = text.slice(n)
  }
  out.push(text)
  return out
}

// Do not split credentials or URLs across a page boundary. Only the exact
// visible final page qualifies, never the assignment, sources or other steps.
export function discussionText(p, page, scrub) {
  if (p.status !== 'result' || !Number.isSafeInteger(page) || page < 0) return ''
  const body = p.parts.revise || p.parts.final
  if (!projectText(body, scrub, 12_000) || shouldSkipMemory(body)) return ''
  return carryText(pages(body)[page], scrub)
}

export function progress(p, button, { note, part, page = 0, publishing = false, starts, seconds } = {}) {
  const ready = p.status === 'result' || p.status === 'question'
  const result = p.parts.revise ? 'revise' : 'final'
  const focus = part || (ready ? (p.status === 'result' ? result : 'review') : null)
  // Keep the accepted text in the owner's chat, including earlier pages.
  // Navigation and revision from a result should never replace that message.
  const keep = p.status === 'result' && focus === result
  const open = (text, action, attrs = {}, style) => button(text, {
    action: 'project_' + action, id: p.id, rev: p.rev, ...(keep && { preserve: true, once: true }), ...attrs,
  }, style)
  const rows = []
  const lines = [
    ...(note ? [html(note), ''] : []),
    '<b>Проект</b>  ·  ' + (publishing ? 'План принят' : label[p.status]),
    html(clip(p.goal, 95)), '',
  ]
  if (focus && p.parts[focus]) {
    const title = { draft: 'Черновик', review: 'Рецензия', final: 'Итог', revise: 'Новый итог', source: 'Фрагмент страницы' }[focus]
    const chunks = pages(p.parts[focus])
    page = Math.max(0, Math.min(page, chunks.length - 1))
    lines.push('<b>' + title + '</b>' + (chunks.length > 1 ? ' · ' + (page + 1) + '/' + chunks.length : ''), html(chunks[page]))
    if (chunks.length > 1) rows.push([
      ...(page ? [open('‹ Назад', 'part', { part: focus, page: page - 1 })] : []),
      ...(page + 1 < chunks.length ? [open('Дальше ›', 'part', { part: focus, page: page + 1 })] : []),
    ])
    if (focus === 'source') lines.push('', html(p.url))
    if (keep) {
      if (chunks.length > 1) lines.push('', 'Откройте нужные страницы до окончания срока. Автоматически приходит только первая.')
      if (discussionText(p, page)) {
        rows.push([open(chunks.length > 1 ? 'Обсудить страницу ' + (page + 1) : 'Обсудить итог', 'discuss', { page })])
        rows.push([open(chunks.length > 1 ? 'На компьютер · стр. ' + (page + 1) : 'На компьютер', 'desktop', { page })])
        lines.push('', 'Временное обсуждение требует подтверждения. Вопросы оплачиваются отдельно в пределах дневного лимита.')
      } else {
        lines.push('', 'Обсуждение недоступно. Для переноса нужен обычный текст без ссылок, контактов и закрытых данных.')
      }
    }
  } else {
    if (p.step && ['arming', 'queue', 'working'].includes(p.status)) {
      const order = orderFor(p)
      const current = p.status === 'working' ? activity[p.step] : 'Далее · ' + stages[p.step]
      lines.push('<b>Этап ' + (order.indexOf(p.step) + 1) + ' из ' + order.length + '</b> · ' + current +
        (seconds ? ' · ' + seconds + ' с' : ''), '')
    }
    lines.push(...steps(p))
    if (p.status === 'uncertain') lines.push('', p.deliveryDeferred
      ? 'Результат сохранён. После долгой паузы я не отправляю его автоматически. Откройте без нового запроса к модели.'
      : 'Сообщение уже могло прийти. Откройте сохранённый результат без нового запроса к модели.')
    if (p.reason) lines.push('', reason[p.reason])
  }
  if (p.status === 'question') {
    lines.push('', '<b>Какой итог подготовить?</b>')
    rows.push([open('Краткий', 'format', { format: 'short' }), open('Подробный', 'format', { format: 'long' }, 'primary')])
  } else if (keep && page === pages(p.parts[result]).length - 1) {
    rows.push([open('Принять и завершить', 'accept', {}, 'success')])
    if (p.calls < maxCalls) {
      rows.push([open(p.format === 'short' ? 'Добавить подробностей' : 'Сделать короче', 'revise')])
      lines.push('', 'Можно доработать один раз в пределах согласованной суммы.')
    }
  } else if (p.status === 'uncertain') {
    rows.push([open('Показать без повторной оплаты', 'reveal', {}, 'primary')])
  } else if (p.status === 'paused' || p.status === 'interrupted') {
    rows.push([open(p.status === 'paused' ? 'Продолжить' : 'Повторить этап', 'resume', {}, 'primary')])
  } else if (['arming', 'queue', 'working', 'notice'].includes(p.status)) {
    if (!part) lines.push('', 'Обновляю карточку сам. Если связь задерживается, нажмите «Обновить».')
    if (p.checkpoint && !p.parts.review) lines.push('', 'Перед итогом дождусь вашего выбора.')
    rows.push([open('Обновить', 'refresh'), open('Пауза', 'pause')])
  }
  const parts = Object.keys(p.parts).filter(k => k !== focus && k !== 'source' && !(k === 'final' && result === 'revise'))
  if (parts.length && p.status !== 'uncertain') rows.push(parts.map(k =>
    open(({ draft: 'Черновик', review: 'Рецензия' })[k] || 'Итог', 'part', { part: k })))
  rows.push([
    ...(p.parts.source && focus !== 'source' && p.status !== 'uncertain' ? [open('Источник', 'part', { part: 'source' })] : []),
    ...(part ? [open('К проекту', 'refresh')] : [button('‹ Задачи', { action: 'tasks', preserve: keep, once: true })]),
    open(p.status === 'failed' ? 'Удалить' : 'Остановить', 'stop', {}, 'danger'),
  ])
  lines.push('', model(p), 'Попыток · ' + p.calls + ' из ' + maxCalls + '  ·  лимит проекта ' + usd(p.quote.total))
  if (p.used) {
    if (p.priced === p.calls && (!p.url || p.parts.source)) {
      const estimate = Math.ceil(1e6 * p.estimate) + (p.parts.source ? readFee : 0)
      lines.push('Оценка по пиковому тарифу · ' + usd(estimate))
    }
    lines.push('Фактические списания — в кабинете DeepSeek.')
  }
  lines.push('До ' + wallLabel(p.zone, p.until) + ' ' + html(p.zone) + '  ·  /project')
  if (starts) lines.push(html(starts))
  return { text: lines.join('\n'), rows }
}
