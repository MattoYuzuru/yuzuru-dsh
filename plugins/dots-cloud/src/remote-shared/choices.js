// A deliberately small Telegram rendering of Dots' /опрос and /места.
// No surface documents, model-authored controls, URLs or named actions.
import { randomUUID } from 'node:crypto';
import { carryText } from './carry.js';
import { html, titleFor } from './panels.js';
import { choiceWidget, nearby } from './widgets.js';

const example = '<code>/choose Когда встретимся? | Сегодня | Завтра</code>';
const invalid = 'Введите вопрос и от 2 до 24 разных ответов через |. До 96 знаков в каждом поле.\n\n' + example;
const privateField = 'Нужен короткий текст без ссылок, контактов, команд, кодов доступа и скрытых данных.';
const closed = text => ({ text, rows: [] });
const expired = 'Карточка устарела. Начните заново через /choose или /seats.';
const pageSize = 6;
const reserved = /(?:\b(?:password|passphrase|passcode|cvv|cvc|pin|otp|api[-_ ]?key|private key|access token|login code|verification code)\b|парол[ьяюеи]|токен|ключ (?:доступа|api)|api[- ]?ключ|номер карты|код (?:из смс|входа|подтверждения|доступа)|(?:\d[\s()+-]*){7,}|[A-Za-z0-9_-]{26,})/iu;
const safe = (field, scrub) => carryText(field, scrub, 96) === field &&
  /^[\p{L}\p{M}\d ,.:!?()«»'"’₽$€£%&+–—-]+$/u.test(field) && !reserved.test(field.normalize('NFKC'));

// Recognize malformed and attached commands before the normal paid chat.
export function choiceCommand(raw, username, direct, scrub) {
  if (typeof raw !== 'string') return;
  const text = raw.trim();
  const match = /^\/(choose|poll|опрос|seats|места|hall|зал|widget)(?:@(\w+))?(?:\s+([\s\S]*))?$/iu.exec(text);
  if (!match) {
    if (/^\/(?:widget|hall|зал)(?![\p{L}\d_])/iu.test(text)) {
      return { error: 'Пришлите /hall или вопрос с вариантами отдельным сообщением.\n\n' + example.replace('/choose', '/widget') };
    }
    return;
  }
  if (match[2] && match[2].toLowerCase() !== username.toLowerCase()) return { ignore: true };
  if (!direct) return { error: 'Пришлите команду отдельно, без вложений.' };
  const widget = /^widget$/i.test(match[1]);
  if (/^(hall|зал)$/iu.test(match[1]) || (widget && !match[3])) {
    return match[3] ? { error: 'Отправьте /hall без дополнительных слов.' }
      : { seats: true, row: 0, selected: [], widget: true };
  }
  if (/^(seats|места)$/iu.test(match[1])) return match[3] ? { error: 'Отправьте /seats без дополнительных слов.' }
    : { seats: true, row: 0, selected: [] };
  const error = widget ? invalid.replace('/choose', '/widget') : invalid;
  if (text.length > 4096 || /[\r\n]/.test(text)) return { error };
  const [label, ...options] = (match[3] || '').split('|').map(v => v.trim());
  if (!label || options.length < 2 || options.length > 24 ||
      [label, ...options].some(v => !v || v.length > 96) ||
      new Set(options.map(v => v.normalize('NFKC').toLowerCase())).size !== options.length) return { error };
  if (scrub(text) !== text || ![label, ...options].every(v => safe(v, scrub))) return { error: privateField };
  return { label, options, page: 0, ...(widget && { widget }) };
}

// Matches the fictional Dots hall. Empty aisle after seat 3, no ticket API.
const movie = 'Северный ветер · 19:30 · Зал 2';
const hall = ['.....x', '.x..x.', '......', 'xx...x', '......'].map((layout, row) =>
  Array.from(layout, (mark, col) => mark === 'x' ? null : {
    id: row * 6 + col, row: row + 1, seat: col + 1,
    type: !row && !col ? 'доступное место' : row < 2 ? 'стандарт' : row < 4 ? 'комфорт' : 'VIP',
    price: [500, 500, 750, 750, 980][row],
  }));
const selected = d => hall.flat().filter(s => s && d.selected.includes(s.id));
const seatAt = index => Number.isSafeInteger(index) && hall[Math.floor(index / 6)]?.[index % 6];
const pairs = nearby(hall);
const pairFor = d => pairs.find(i => !d.selected.length || (d.selected.length === 1 && [i, i + 1].includes(d.selected[0])));
const total = d => selected(d).reduce((sum, s) => sum + s.price, 0) + ' ₽';
const position = s => 'ряд ' + s.row + ', место ' + s.seat + ' · ' + s.type + ' (' + s.price + ' ₽)';
const summary = d => d.seats ? 'Демо · ' + movie + '\n' + selected(d).map(position).join('\n') + '\nИтого ' + total(d)
  : d.label + ' — ' + d.options[d.index];
const question = d => d.seats ? 'Кратко оцени выбор мест в примере. Между местами 3 и 4 — проход. Ничего не бронируй.'
  : 'Кратко прокомментируй мой выбор и предложи следующий шаг.';
const identity = view => JSON.stringify([view.botId, view.modelId, view.effort, view.revision]);
const price = route => JSON.stringify([route.key, route.label, route.paid, route.rates]);

function seats(d, go, lines, rows) {
  const scheme = hall.map((seats, row) => {
    const cells = seats.map(s => !s ? '×' : d.selected.includes(s.id) ? '●' : s.seat);
    return (row === d.row ? '›' : ' ') + (row + 1) + '  ' + cells.slice(0, 3).join(' ') + '   ' +
      cells.slice(3).join(' ') + '   ' + seats.find(Boolean).price + ' ₽';
  });
  const free = hall[d.row].filter(Boolean);
  lines.push('<b>Демо · ' + movie + '</b>', 'Пример без бронирования и покупки.',
    '', '<pre>       ━ ЭКРАН ━\n' + scheme.join('\n') + '</pre>',
    '× занято   ● выбрано   ·   Ряд 1, место 1 — ♿', '',
    ...selected(d).map(position), '<b>Выбрано ' + d.selected.length + ' из 2 · ' + total(d) + '</b>', '',
    'Выберите ряд и номер места. Повторное нажатие снимает выбор.',
    'Ряд ' + (d.row + 1) + ' · ' + free.at(-1).type + ' · ' + free[0].price + ' ₽');
  rows.push(hall.map((_, n) => go('Ряд ' + (n + 1), 'row', n, d.row === n ? 'primary' : undefined)));
  rows.push(free.map(s => go((d.selected.includes(s.id) ? '✓' : '') + '№' + s.seat + (s.id === 0 ? ' ♿' : ''), 'seat', s.id,
    d.selected.includes(s.id) ? 'success' : undefined)));
}

const rowMarks = '①②③④⑤';
const rubles = n => String(n).replace(/(\d)(\d{3})$/, '$1 $2') + ' ₽';

// Each keyboard row is a physical row. The circled number and unavailable
// places return a short, owner-only tooltip without replacing the controls.
function hallKeyboard(d, go, lines, rows) {
  const [title, time, room] = movie.split(' · ');
  const picked = selected(d);
  const sum = rubles(picked.reduce((n, s) => n + s.price, 0));
  const across = picked.length === 2 && picked[0].row === picked[1].row && picked[0].seat === 3 && picked[1].seat === 4;
  lines.push('<b>🎬  ' + title + '</b>', time + '  ·  ' + room + '  ·  Демо без брони',
    '<blockquote>① ②   Стандарт  ·  ' + rubles(hall[0][1].price) +
    '\n③ ④   Комфорт  ·  ' + rubles(hall[2][1].price) +
    '\n⑤        VIP  ·  ' + rubles(hall[4][1].price) + '</blockquote>',
    picked.length ? '<b>Выбрано ' + picked.length + ' из 2  ·  ' + sum + '</b>' : '<b>Выберите до двух мест</b>',
    ...picked.map(s => 'Ряд ' + s.row + ' · место ' + s.seat + '  ·  ' + rubles(s.price)),
    across ? '<b>Между этими местами проход</b>' : 'Проход между местами 3 и 4',
    '× занято  ·  ♿ ряд 1, место 1',
    '━━━━━━  ЭКРАН  ━━━━━━');
  for (const [r, row] of hall.entries()) {
    rows.push([go(rowMarks[r], 'row_info', r, 'primary'), ...row.map((seat, col) => {
      if (!seat) return go('×', 'taken', r * 6 + col);
      const on = d.selected.includes(seat.id);
      return go(on ? '✓' : seat.id === 0 ? '♿' : String(seat.seat), 'seat', seat.id, on ? 'success' : undefined);
    })]);
  }
  const i = pairFor(d);
  if (i != null) {
    const a = seatAt(i), b = seatAt(i + 1);
    const action = picked.length ? 'Добавить рядом' : 'Два рядом';
    const label = action + ' · ' + rowMarks[a.row - 1] + '  ' + a.seat + ' и ' + b.seat + ' · ' + rubles(a.price + b.price);
    rows.push([go(label, 'pair', i, picked.length ? undefined : 'primary')]);
  }
  if (picked.length) rows.push([go('Проверить выбор · ' + sum, 'review', null, 'primary')]);
  rows.push([...(picked.length === 2 ? [go('Сбросить', 'reset')] : []), go('Закрыть', 'close')]);
}

function poll(d, go, lines, rows) {
  lines.push('<b>' + html(d.label) + '</b>', d.index == null ? 'Выберите один вариант.' : 'Выбрано · ' + html(d.options[d.index]));
  const start = d.page * pageSize;
  const values = d.options.slice(start, start + pageSize);
  if (values.some(v => v.length > 30)) lines.push('', ...values.map((v, i) => (start + i + 1) + '. ' + html(v)));
  values.forEach((value, i) => {
    const n = start + i;
    const label = value.length > 30 ? Array.from(value).slice(0, 27).join('') + '…' : value;
    rows.push([go((d.index === n ? '✓ ' : '') + (n + 1) + '. ' + label, 'pick', n, d.index === n ? 'success' : undefined)]);
  });
  if (d.options.length > pageSize) rows.push([
    ...(start ? [go('‹ Назад', 'page', d.page - 1)] : []),
    ...(start + pageSize < d.options.length ? [go('Дальше ›', 'page', d.page + 1)] : []),
  ]);
}

// One RAM-only draft. Restart, expiry or another owner action retires every
// callback. The opaque button map contains no prompt, options, price or route.
export function telegramChoices({ adapter, scrub, now, button }) {
  let draft, timer;
  function clear() { clearTimeout(timer); draft = null; }
  function valid(cmd) {
    return draft && draft.id === cmd.id && draft.until > now() && draft.created <= now();
  }
  function sending(cmd) {
    return cmd?.action === 'choice' && cmd.op === 'send' && valid(cmd) && draft.reviewUntil > now();
  }
  function hint(cmd) {
    if (cmd?.action !== 'choice' || !valid(cmd) || !draft.widget || !draft.seats) return;
    const { op, index } = cmd;
    if (op === 'row_info') {
      const free = hall[index].filter(Boolean);
      return 'Ряд ' + (index + 1) + ' · ' + free.at(-1).type + ' · ' + rubles(free[0].price) +
        '. Свободно ' + free.length + ' из 6. Нажмите номер места.';
    }
    if (op === 'taken') return 'Ряд ' + (Math.floor(index / 6) + 1) + ' · место ' + (index % 6 + 1) + ' занято.';
    if (op === 'seat' && draft.selected.length === 2 && !draft.selected.includes(index)) {
      return 'Уже выбрано два места. Снимите одну отметку, чтобы выбрать другое.';
    }
  }
  function bindWidget(id, messageId) {
    if (valid({ id }) && draft.widget && Number.isSafeInteger(messageId) && messageId > 0) {
      draft.widgetMessage = messageId;
    }
  }
  // Only an acknowledged, live message can propose an answer. Prices,
  // questions and all actions come from this draft, never from the client.
  function fromWidget(messageId, data) {
    const d = draft;
    if (!d?.widgetMessage || d.widgetMessage !== messageId || !valid(d) ||
        typeof data !== 'string' || data.length > 7) return;
    if (d.seats) {
      if (!/^s:(0|[1-9]\d?)(?:,(0|[1-9]\d?))?$/.test(data)) return;
      const ids = data.slice(2).split(',').map(Number);
      if (new Set(ids).size !== ids.length || !ids.every(seatAt)) return;
      d.selected = ids;
      d.row = Math.floor(ids[0] / 6);
    } else {
      if (!/^p:(0|[1-9]\d?)$/.test(data)) return;
      const index = Number(data.slice(2));
      if (!d.options[index]) return;
      d.index = index;
      d.page = Math.floor(index / pageSize);
    }
    delete d.widgetMessage;
    d.widget = false;
    return { action: 'choice', id: d.id, op: 'review' };
  }
  async function handle(cmd, view, signal) {
    if (cmd.input) {
      clear();
      if (cmd.input.error) return closed(cmd.input.error);
      draft = { ...cmd.input, who: identity(view), created: now(), until: now() + 600_000 };
      timer = setTimeout(clear, 600_000);
      timer.unref?.();
    } else if (!valid(cmd)) return closed(expired);
    const d = draft;
    const { op, index } = cmd;
    // Spend the old controls before awaiting anything, even a failed edit.
    d.id = randomUUID();
    const end = message => { clear(); return closed(message); };
    if (op === 'close') return end('Карточка закрыта. Модели ничего не отправлено.');
    if (d.who !== identity(view)) return end('Собеседник или модель изменились. ' + expired);
    if (!d.seats && ![d.label, ...d.options].every(v => safe(v, scrub))) return end(privateField);
    const go = (text, op, index, style) => button(text, { action: 'choice', id: d.id, op, index }, style);
    const lines = [], rows = [];
    if (op === 'review' || op === 'send') {
      if (!(d.seats ? d.selected.length : d.options[d.index])) return end(expired);
      const context = summary(d), text = question(d);
      if (!carryText(context, scrub) || !carryText(text, scrub)) return end(privateField);
      const selection = { botId: view.botId, modelId: view.modelId, effort: view.effort, revision: view.revision };
      let route;
      if (!view.paused && view.botId && view.modelId) {
        try { route = await adapter.carryRoute(selection); } catch {}
      }
      signal.throwIfAborted();
      if (d !== draft || now() >= d.until) return closed(expired);
      const available = route?.key && route.label && scrub(route.label) === route.label &&
        (!route.paid || (Array.isArray(route.rates) && route.rates.length === 2 &&
          route.rates.every(n => Number.isFinite(n) && n >= 0)));
      if (op === 'send') {
        if (!available || !(d.reviewUntil > now()) || price(route) !== d.price || !carryText(context, scrub)) {
          return end('Модель, цена или доступ изменились. Выбор не отправлен.');
        }
        clear();
        return { send: { route, selection, context, text, until: d.reviewUntil } };
      }
      lines.push('<b>Ваш выбор</b>', '', html(context), '');
      if (available) {
        d.reviewUntil = Math.min(d.until, now() + 180_000);
        d.price = price(route);
        lines.push(html(text), '', html(titleFor(view.bots, view.botId, 'Dots')) + ' · ' + html(route.label),
          route.paid ? 'Платный API · вход и выход за 1 млн токенов · ' +
            route.rates.map(n => n.toLocaleString('ru-RU', { maximumFractionDigits: 6 }) + ' $').join(' / ')
            : 'Действующий план или локальная модель. Могут расходоваться лимиты.',
          'Отправлю только показанный выбор и вопрос. Временный диалог до 20 минут, без инструментов и памяти Dots.',
          'Подтверждение до 3 минут. Выход — /carry стоп.');
        rows.push([go('Обсудить с моделью', 'send', null, 'primary')]);
      } else lines.push('Обсуждение сейчас недоступно. Для отправки выберите текстовую модель через /model и откройте карточку заново.');
      rows.push([go('Изменить', 'edit'), go('Закрыть', 'close')]);
    } else {
      delete d.reviewUntil;
      const grid = d.widget && d.seats;
      if (op === 'seat' && d.seats && seatAt(index) && (grid || d.row === Math.floor(index / 6))) {
        if (d.selected.includes(index)) d.selected = d.selected.filter(n => n !== index);
        else if (d.selected.length < 2) d.selected.push(index);
        else lines.push('Можно выбрать только два места. Сначала снимите одно из них.', '');
      } else if (grid && op === 'pair' && index != null && index === pairFor(d)) {
        d.selected = [index, index + 1];
      } else if (grid && op === 'reset') {
        d.selected = [];
      } else if (op === 'row' && d.seats && hall[index]) d.row = index;
      else if (op === 'pick' && !d.seats && d.options[index]) d.index = index;
      else if (op === 'page' && !d.seats && d.options[index * pageSize]) d.page = index;
      else if (!cmd.input && op !== 'edit') return end(expired);
      if (grid) hallKeyboard(d, go, lines, rows);
      else {
        (d.seats ? seats : poll)(d, go, lines, rows);
        lines.push('', 'Бесплатно · до 10 минут · без вызова модели.');
        rows.push([go('Закрыть', 'close'), ...((d.seats ? d.selected.length : d.index != null)
          ? [go('Проверить выбор', 'review', null, 'primary')] : [])]);
      }
    }
    const card = { text: lines.join('\n'), rows };
    if (cmd.input?.widget) {
      const params = choiceWidget(d, movie, hall);
      if (params && scrub(params.chat_data) === params.chat_data) card.widget = { id: d.id, params };
      else card.text = 'Список не помещается в виджет. Показываю кнопки.\n\n' + card.text;
    }
    return card;
  }
  return { handle, sending, clear, bindWidget, fromWidget, hint };
}
