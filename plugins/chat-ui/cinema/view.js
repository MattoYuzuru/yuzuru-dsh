const css = `
.cinema{--cinema-line:var(--dsw-alias-border-l2,#dbe0e9);--cinema-muted:var(--dsw-alias-label-secondary,#50617a);--cinema-soft:#edf3fa;--cinema-accent:#2857a6;--cinema-on:#fff;--cinema-selected:#24487f;display:grid;gap:14px;padding:clamp(10px,3vw,20px);min-width:0;line-height:1.45;overflow-wrap:anywhere}
.cinema-dark{--cinema-line:var(--dsw-alias-border-l2,#5b6371);--cinema-muted:var(--dsw-alias-label-secondary,#c0cbde);--cinema-soft:#303d53;--cinema-accent:#a8c9ff;--cinema-on:#142446;--cinema-selected:#afccff}
.cinema *{box-sizing:border-box}
.cinema h2,.cinema h3,.cinema p,.cinema ul{margin:0}
.cinema h2{font-size:20px;line-height:1.2}
.cinema h3{font-size:16px}
.cinema small,.cinema-meta,.cinema-legend{font-size:12px;color:var(--cinema-muted)}
.cinema-section{display:grid;gap:8px;min-width:0}
.cinema-sessions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr));gap:7px}
.cinema button{background:transparent;color:inherit;font:inherit;line-height:1.25;cursor:pointer;border:1px solid var(--cinema-line);border-radius:8px;padding:7px 10px;min-height:34px}
.cinema button:hover:not(:disabled){background:var(--cinema-soft)}
.cinema button:disabled{cursor:default}
.cinema button:focus-visible{outline:2px solid var(--cinema-accent);outline-offset:2px}
.cinema .cinema-session{text-align:left;display:grid;gap:4px;padding:7px 9px}
.cinema .cinema-session[aria-pressed=true]{border-color:var(--cinema-accent);background:var(--cinema-soft)}
.cinema .cinema-primary{background:var(--cinema-accent);color:var(--cinema-on);border-color:var(--cinema-accent);font-weight:600}
.cinema .cinema-primary:hover:not(:disabled){background:var(--cinema-selected)}
.cinema .cinema-primary:disabled{background:var(--cinema-soft);border-color:var(--cinema-line);color:var(--cinema-muted)}
.cinema-screen{text-align:center;border-top:2px solid var(--cinema-line);border-radius:50%;color:var(--cinema-muted);max-width:330px;width:78%;margin:7px auto 0;padding-top:5px;font-size:12px}
.cinema-map{display:grid;gap:4px;max-width:435px;width:100%;margin:auto}
.cinema-row{display:grid;grid-template-columns:16px repeat(4,minmax(0,1fr)) minmax(4px,.5fr) repeat(4,minmax(0,1fr));gap:clamp(2px,1vw,6px);align-items:center;text-align:center}
.cinema .cinema-seat{border-radius:9px 9px 4px 4px;padding:0;min-height:30px;font-size:13px;font-variant-numeric:tabular-nums}
.cinema .cinema-seat[data-kind=accessible]{border-style:dashed}
.cinema .cinema-seat[data-kind=sofa]{border-bottom-width:3px}
.cinema .cinema-seat[data-unavailable=true]{background:var(--cinema-soft);color:var(--cinema-muted);border-color:transparent}
.cinema .cinema-seat[aria-pressed=true]{background:var(--cinema-accent);border-color:var(--cinema-accent);color:var(--cinema-on)}
.cinema .cinema-seat[aria-pressed=true]:hover:not(:disabled){background:var(--cinema-selected)}
.cinema-panel{padding:10px 12px;border:1px solid var(--cinema-line);border-radius:10px;display:grid;gap:8px;min-width:0}
.cinema-actions{display:flex;flex-wrap:wrap;align-items:center;gap:7px}
.cinema-terms{padding-left:17px}
.cinema-timer{font-variant-numeric:tabular-nums}
`
const kinds = { standard: 'Обычное', accessible: 'Доступное', sofa: 'Диван' }
const problems = {
  invalid: 'Не удалось распознать действие.',
  stale: 'Данные обновились в другом окне. Проверьте текущий выбор.',
  expired: 'Срок проверки истёк. Обновите места.',
  unavailable: 'Часть мест занята. Выберите другие.',
  occupied: 'Места заняли после открытия схемы. Схема обновлена.',
  price: 'Цена изменилась. Проверьте новую сумму.',
  pair: 'Места на диване бронируются вместе.',
  held: 'У вас уже есть активная бронь.',
  showMoved: 'Этот сеанс уже начался. Выберите новый сеанс.',
}
const currency = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 })
const money = amount => currency.format(amount)
const timeOf = show => new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: show.timeZone }).format(show.startsAt)
const place = seat => `Ряд ${seat.row}, место ${seat.number}`
const details = show => `${timeOf(show)} МСК · Зал ${show.hall} · ${show.format}`

export function mountCinema(root, value, opts = {}) {
  if (value?.v !== 1 || value.template !== 'cinema' || Object.keys(value).length !== 2) throw Error('Неверный формат киноафиши.')
  const doc = root.ownerDocument
  function el(tag, text, className) {
    const node = doc.createElement(tag)
    if (text) node.textContent = text
    if (className) node.className = className
    return node
  }
  const styles = el('style', css)
  const card = el('section', '', opts.dark ? 'cinema cinema-dark' : 'cinema')
  card.setAttribute('aria-label', 'Билеты в кино')
  root.replaceChildren(styles, card)
  if (typeof opts.cinema !== 'function') {
    card.append(el('p', 'Тестовая касса доступна в завершённом ответе с подключением к Host.'))
    return () => card.remove()
  }

  let data, serverOffset, busy = false, disposed = false, reviewCheckout = false
  let message = '', recovery = null, receipt, focus, timer, rendersAt = Infinity
  let picks = new Set()

  function button(label, key, run, className = '', disabled = false) {
    const node = el('button', label, className)
    node.type = 'button'
    node.dataset.focus = key
    node.disabled = busy || disabled
    node.addEventListener('click', run)
    return node
  }

  function sync(result, expectedBookingId) {
    if (!result || typeof result.now !== 'number' || !Array.isArray(result.screenings)) {
      throw Error('Invalid cinema response')
    }
    const previous = data?.flow?.snapshot.id
    const next = result.flow?.snapshot.id
    const sameShow = data?.flow?.snapshot.show.id === result.flow?.snapshot.show.id
    const activeBookingId = result.flow?.booking?.id
    if (data?.flow?.booking?.id !== activeBookingId) reviewCheckout = false
    data = result
    serverOffset = result.now - performance.now()
    message = problems[result.problem] || ''
    if (previous !== next && (!sameShow || !['occupied', 'price'].includes(result.problem))) picks.clear()
    if (result.flow) {
      const current = result.flow.quote?.seats.map(seat => seat.id)
      const available = result.flow.snapshot.seats.filter(seat => seat.available).map(seat => seat.id)
      picks = new Set(current || [...picks].filter(id => available.includes(id)))
    }
    if (expectedBookingId) {
      if (result.booking?.id !== expectedBookingId || result.problem) {
        recovery = expectedBookingId
        message = 'Статус этого заказа пока недоступен. Проверьте его снова.'
        return
      }
      if (activeBookingId !== expectedBookingId) receipt = result.booking
    }
    recovery = null
  }

  async function run(method, args = {}) {
    if (busy || disposed) return
    const action = method === 'reserve' || method === 'checkout'
    focus = card.getRootNode().activeElement?.dataset.focus
    busy = true
    if (method === 'checkout') reviewCheckout = false
    message = method === 'status' ? 'Проверяем статус заказа…' : 'Обращаемся в тестовую кассу…'
    draw()
    try {
      const result = await opts.cinema(method, args)
      if (disposed) return
      if (method === 'checkout' && result?.flow?.booking?.id !== args.bookingId) throw Error('Checkout status unavailable')
      sync(result, method === 'status' ? args.bookingId : undefined)
    } catch {
      if (disposed) return
      if (action) {
        const pending = method === 'checkout' ? args.bookingId : 'catalog'
        recovery = pending
        message = 'Проверяем статус заказа…'
        draw()
        try {
          const result = pending === 'catalog' ? await opts.cinema('catalog', {}) : await opts.cinema('status', { bookingId: pending })
          if (!disposed) sync(result, pending === 'catalog' ? undefined : pending)
        } catch {
          message = 'Статус заказа пока недоступен. Проверьте его снова.'
        }
      } else {
        if (method === 'status') recovery = args.bookingId
        message = 'Не удалось связаться с тестовой кассой. Попробуйте ещё раз.'
      }
    } finally {
      busy = false
      if (!disposed) draw()
    }
  }

  function choose(seat, seats) {
    const group = seat.group ? seats.filter(item => item.group === seat.group).map(item => item.id) : [seat.id]
    if (picks.has(seat.id)) group.forEach(id => picks.delete(id))
    else if (picks.size + group.length <= 2) group.forEach(id => picks.add(id))
    else {
      message = 'Снимите часть выбора, чтобы добавить другие места.'
      draw(true)
      return
    }
    message = ''
    draw(true)
  }

  function countdown(panel, end, label) {
    const output = el('span', '', 'cinema-meta cinema-timer')
    output.dataset.until = String(end)
    output.dataset.label = label
    rendersAt = Math.min(rendersAt, end)
    panel.append(output)
  }

  function clock() {
    const now = serverOffset + performance.now()
    if (now >= rendersAt && !busy) {
      if (data.flow?.booking?.status === 'held' && data.flow.booking.expiresAt <= now) reviewCheckout = false
      draw(true)
      return
    }
    for (const output of card.querySelectorAll('[data-until]')) {
      const seconds = Math.max(0, Math.ceil((Number(output.dataset.until) - now) / 1000))
      const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
      output.textContent = output.dataset.label + ' ' + remaining
    }
  }

  function terms(parent, quote) {
    parent.append(el('div', quote.seller.name, 'cinema-meta'), el('strong', quote.show.title + ' · ' + details(quote.show)))
    const items = el('ul', '', 'cinema-terms')
    for (const seat of quote.seats) items.append(el('li', place(seat) + ' · ' + money(seat.priceRub)))
    parent.append(items, el('p', 'Билеты ' + money(quote.subtotalRub) + ' · Сбор ' + money(quote.feesRub)), el('strong', 'Итого ' + money(quote.totalRub) + ' (' + quote.seller.currency + ')'))
  }

  function actions(parent, ...buttons) {
    const row = el('div', '', 'cinema-actions')
    row.append(...buttons)
    parent.append(row)
  }

  function drawSeats(flow, now) {
    const { snapshot, quote } = flow
    const body = el('div', '', 'cinema-section')
    body.append(el('h3', 'Выберите два места'))
    if (snapshot.expiresAt <= now) {
      body.append(el('p', 'Срок действия схемы истёк.'))
      actions(body, snapshot.show.startsAt <= now
        ? button('Обновить сеансы', 'refresh-map', () => run('catalog'), 'cinema-primary')
        : button('Обновить места', 'refresh-map', () => run('select', { screeningId: snapshot.show.id, startsAt: snapshot.show.startsAt, revision: data.revision }), 'cinema-primary'))
      card.append(body)
      return
    }
    rendersAt = Math.min(rendersAt, snapshot.expiresAt)
    const map = el('div', '', 'cinema-map')
    map.setAttribute('role', 'group')
    map.setAttribute('aria-label', 'Схема зала')
    for (let rowNumber = 1; rowNumber <= 5; rowNumber += 1) {
      const row = el('div', '', 'cinema-row')
      row.append(el('small', String(rowNumber)))
      for (const seat of snapshot.seats.filter(item => item.row === rowNumber)) {
        if (seat.number === 5) row.append(el('span'))
        const picked = picks.has(seat.id)
        const node = button(seat.available ? (picked ? '✓' : String(seat.number)) : '×', 'seat-' + seat.id, () => choose(seat, snapshot.seats), 'cinema-seat', !seat.available)
        node.dataset.kind = seat.kind
        node.dataset.unavailable = String(!seat.available)
        const label = [place(seat), kinds[seat.kind], seat.available ? money(seat.priceRub) : 'занято'].join(' · ')
        node.setAttribute('aria-label', label)
        node.title = label
        if (seat.available) node.setAttribute('aria-pressed', String(picked))
        row.append(node)
      }
      map.append(row)
    }
    body.append(el('div', 'Экран', 'cinema-screen'), map, el('p', '× занято · ✓ выбрано · Пунктир — доступные места · Нижняя полоска — диван', 'cinema-legend'))
    const chosen = snapshot.seats.filter(seat => picks.has(seat.id))
    const total = chosen.reduce((sum, seat) => sum + seat.priceRub + snapshot.feePerTicket, 0)
    const info = el('p', chosen.length ? chosen.map(place).join(' · ') + ' · ' + money(total) + ' со сбором' : 'Выбрано 0 из 2')
    info.setAttribute('role', 'status')
    body.append(info)
    const canReserve = quote && quote.expiresAt > now && quote.seats.every(seat => picks.has(seat.id))
    actions(body, button(canReserve ? 'Проверить ещё раз' : 'Проверить места', 'check', () => run('check', { snapshotId: snapshot.id, seatIds: [...picks] }), canReserve ? '' : 'cinema-primary', picks.size !== 2))
    if (canReserve) {
      const panel = el('section', '', 'cinema-panel')
      panel.append(el('h3', 'Подтверждение брони'))
      terms(panel, quote)
      countdown(panel, quote.expiresAt, 'Условия действуют ещё')
      actions(panel, button('Подтвердить бронь', 'reserve', () => run('reserve', { quoteId: quote.id }), 'cinema-primary'))
      body.append(panel)
    }
    card.append(body)
  }

  function drawBooking(booking, now, archived = false) {
    const panel = el('section', '', 'cinema-panel')
    const status = booking.status === 'held' && booking.expiresAt <= now ? 'expired' : booking.status
    const labels = {
      held: reviewCheckout ? 'Тестовая оплата' : 'Места забронированы',
      paid: 'Стенд выдал билеты',
      declined: 'Стенд отклонил оплату',
      expired: 'Бронь истекла',
    }
    panel.append(el('h3', labels[status]))
    if (archived) panel.append(el('p', 'Заказ из предыдущего сеанса', 'cinema-meta'))
    terms(panel, booking.terms)
    if (status === 'held') {
      countdown(panel, booking.expiresAt, 'Бронь действует ещё')
      if (reviewCheckout) panel.append(el('p', 'Стенд имитирует оплату. Вводить платёжные данные не нужно.', 'cinema-meta'))
    }
    if (status === 'paid') {
      const tickets = el('ul', '', 'cinema-terms')
      for (const ticket of booking.tickets) tickets.append(el('li', `Место ${ticket.seat.replace('-', '/')} · ${ticket.code}`))
      panel.append(tickets)
    }
    const controls = []
    const observe = button('Проверить статус', 'status-' + booking.id, () => run('status', { bookingId: booking.id }))
    if (status === 'held' && !archived && !recovery) {
      controls.push(reviewCheckout
        ? button('Оплатить на стенде', 'pay', () => run('checkout', { bookingId: booking.id }), 'cinema-primary')
        : button('Перейти к тестовой оплате', 'to-pay', () => { reviewCheckout = true; focus = 'pay'; draw() }, 'cinema-primary'))
    }
    if (reviewCheckout && status === 'held' && !archived && !recovery) controls.push(button('Вернуться к брони', 'back', () => { reviewCheckout = false; focus = 'to-pay'; draw() }))
    if (!recovery || recovery === booking.id) controls.push(observe)
    if (archived && !recovery) controls.push(button('Закрыть сведения', 'close-receipt', () => { receipt = undefined; draw() }))
    if (controls.length) actions(panel, ...controls)
    card.append(panel)
  }

  function draw(restoreFocus = false) {
    if (disposed) return
    if (restoreFocus) focus = card.getRootNode().activeElement?.dataset.focus
    rendersAt = Infinity
    card.replaceChildren(el('h2', 'Билеты в кино'))
    card.setAttribute('aria-busy', String(busy))
    if (data) {
      card.append(el('p', data.seller.name, 'cinema-meta'))
      const now = serverOffset + performance.now()
      const current = data.flow?.snapshot.show
      const booking = data.flow?.booking
      const holding = booking?.status === 'held' && booking.expiresAt > now
      if (holding) rendersAt = booking.expiresAt
      const list = el('div', '', 'cinema-sessions')
      list.setAttribute('role', 'group')
      list.setAttribute('aria-label', 'Сеансы')
      for (const show of data.screenings) {
        const selected = current?.id === show.id && current.startsAt === show.startsAt
        const node = button(show.title, 'show-' + show.id, () => run('select', { screeningId: show.id, startsAt: show.startsAt, revision: data.revision }), 'cinema-session', holding || Boolean(recovery) || selected && !booking)
        node.append(el('small', details(show)), el('small', 'От ' + money(show.fromRub) + ' за место'))
        node.setAttribute('aria-pressed', String(selected))
        list.append(node)
      }
      card.append(list)
      if (receipt && receipt.id !== booking?.id) drawBooking(receipt, now, true)
      if (booking) drawBooking(booking, now)
      else if (data.flow && !recovery) drawSeats(data.flow, now)
      if (recovery === 'catalog') actions(card, button('Проверить статус', 'recover', () => run('catalog')))
      else if (recovery && recovery !== booking?.id && recovery !== receipt?.id) actions(card, button('Проверить статус заказа', 'recover', () => run('status', { bookingId: recovery })))
    } else if (!busy) {
      actions(card, button('Загрузить сеансы', 'reload', () => run('catalog'), 'cinema-primary'))
    }
    if (message) {
      const status = el('p', message, 'cinema-meta')
      status.setAttribute('role', 'status')
      card.append(status)
    }
    if (!busy && focus) {
      const next = [...card.querySelectorAll('button')].find(node => node.dataset.focus === focus && !node.disabled)
      next?.focus({ preventScroll: true })
      focus = undefined
    }
    clock()
  }

  void run('catalog')
  timer = setInterval(clock, 400)
  return () => {
    disposed = true
    clearInterval(timer)
    card.remove()
    styles.remove()
  }
}
